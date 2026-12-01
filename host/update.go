package main

// Updates. A release carries update.json (its version and the SHA-256 of every
// file) signed with a key that is not in this repository. The helper installs
// only a newer version whose signature and checksums match, so whoever can
// write to the download address alone cannot change what runs here.

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// updateKey is the public half of the release signing key (tools/release.sh).
var updateKey = "sIE0L/GadCbC7ABwDTrWuRGSEVxjkrWD6Za+1MxnGPE="

const (
	maxManifest = 64 << 10
	maxBinary   = 100 << 20
	maxZip      = 30 << 20
	maxUnzipped = 80 << 20
)

type releaseManifest struct {
	Version string            `json:"version"`
	Assets  map[string]string `json:"assets"` // file name -> SHA-256, hex
}

// UpdateStatus is the answer to the extension's "update".
type UpdateStatus struct {
	State     string `json:"state"`     // current | available | updated
	Helper    string `json:"helper"`    // the version answering
	Installed string `json:"installed"` // the version in place on disk
	Latest    string `json:"latest"`
	Mode      string `json:"mode"` // store | unpacked | ""
}

// newer reports whether version a comes after b ("2.0.10" after "2.0.9").
func newer(a, b string) bool {
	pa, pb := versionParts(a), versionParts(b)
	for i := range 4 {
		if pa[i] != pb[i] {
			return pa[i] > pb[i]
		}
	}
	return false
}

func versionParts(v string) (out [4]int) {
	for i, p := range strings.SplitN(v, ".", 4) {
		out[i], _ = strconv.Atoi(p)
	}
	return
}

// checkBase allows https, and plain http only to this computer (tests).
func checkBase(base string) error {
	u, err := url.Parse(base)
	if err != nil || u.Host == "" {
		return fmt.Errorf("the download address %q is not valid", base)
	}
	if u.Scheme == "https" {
		return nil
	}
	if ip := net.ParseIP(u.Hostname()); u.Scheme == "http" && ip != nil && ip.IsLoopback() {
		return nil
	}
	return fmt.Errorf("the download address must start with https://")
}

func download(ctx context.Context, base, name string, limit int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", strings.TrimRight(base, "/")+"/"+name, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "slvpn-host")
	req.Header.Set("Cache-Control", "no-cache")
	client := &http.Client{CheckRedirect: func(r *http.Request, via []*http.Request) error {
		if len(via) > 8 {
			return errors.New("too many redirects")
		}
		return checkBase(r.URL.String())
	}}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("can't download %s: %w", name, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("can't download %s: the server answered %d", name, resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, fmt.Errorf("can't download %s: %w", name, err)
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("%s is far bigger than it should be", name)
	}
	return data, nil
}

// latestRelease fetches update.json and proves it was signed with our key.
func latestRelease(ctx context.Context, base string) (*releaseManifest, error) {
	if err := checkBase(base); err != nil {
		return nil, err
	}
	raw, err := download(ctx, base, "update.json", maxManifest)
	if err != nil {
		return nil, err
	}
	sig64, err := download(ctx, base, "update.json.sig", 1024)
	if err != nil {
		return nil, err
	}
	key, err := base64.StdEncoding.DecodeString(updateKey)
	if err != nil || len(key) != ed25519.PublicKeySize {
		return nil, errors.New("this build has no update key")
	}
	sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(sig64)))
	if err != nil || !ed25519.Verify(key, raw, sig) {
		return nil, errors.New("the update's signature does not match; nothing was installed")
	}
	var m releaseManifest
	if err := json.Unmarshal(raw, &m); err != nil || m.Version == "" {
		return nil, errors.New("the update list can't be read")
	}
	return &m, nil
}

// asset downloads one file of a release and checks it against the signed list.
func (m *releaseManifest) asset(ctx context.Context, base, name string, limit int64) ([]byte, error) {
	want, ok := m.Assets[name]
	if !ok {
		return nil, fmt.Errorf("the release has no %s", name)
	}
	data, err := download(ctx, base, name, limit)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(data)
	if !strings.EqualFold(hex.EncodeToString(sum[:]), want) {
		return nil, fmt.Errorf("%s does not match its checksum; nothing was installed", name)
	}
	return data, nil
}

func hostAsset() string {
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	return fmt.Sprintf("slvpn-host-%s-%s%s", runtime.GOOS, runtime.GOARCH, ext)
}

// unpackExtension writes the extension's files into dir, replacing what is
// there. manifest.json goes last, so Chrome never sees a new version number on
// old files, and files the new version dropped are removed.
func unpackExtension(data []byte, dir string) error {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return fmt.Errorf("the extension download is damaged: %w", err)
	}
	files := map[string][]byte{}
	total := int64(0)
	for _, f := range zr.File {
		if strings.HasSuffix(f.Name, "/") {
			continue
		}
		name := filepath.FromSlash(f.Name)
		if !filepath.IsLocal(name) || strings.Contains(f.Name, "\\") || !f.Mode().IsRegular() {
			return fmt.Errorf("the extension download has a file it shouldn't: %q", f.Name)
		}
		r, err := f.Open()
		if err != nil {
			return err
		}
		body, err := io.ReadAll(io.LimitReader(r, maxUnzipped-total+1))
		r.Close()
		if err != nil {
			return err
		}
		if total += int64(len(body)); total > maxUnzipped {
			return errors.New("the extension download is far bigger than it should be")
		}
		files[filepath.Clean(name)] = body
	}
	if _, ok := files["manifest.json"]; !ok {
		return errors.New("the extension download has no manifest.json")
	}
	names := make([]string, 0, len(files))
	for n := range files {
		if n != "manifest.json" {
			names = append(names, n)
		}
	}
	slices.Sort(names)
	for _, n := range append(names, "manifest.json") {
		path := filepath.Join(dir, n)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		if err := writeFileAtomic(path, files[n], 0o644); err != nil {
			return err
		}
	}
	// server.json is written by the installer, never part of a download.
	return filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return err
		}
		if _, ok := files[rel]; !ok {
			return os.Remove(path)
		}
		return nil
	})
}

var updating sync.Mutex

// update looks for a newer release and, with apply, installs it: the helper's
// own file, and the extension's folder when Chrome doesn't update it itself.
// Chrome picks the helper up at its next start.
func (m *manager) update(ctx context.Context, apply bool) (*UpdateStatus, error) {
	updating.Lock()
	defer updating.Unlock()
	ctx, cancel := context.WithTimeout(ctx, 110*time.Second)
	defer cancel()
	return runUpdate(ctx, apply)
}

func runUpdate(ctx context.Context, apply bool) (*UpdateStatus, error) {
	cfg := loadAppConfig()
	base := cfg.Updates
	if base == "" {
		base = defaultUpdates
	}
	installed := Version
	if newer(cfg.Installed, installed) {
		installed = cfg.Installed
	}
	st := &UpdateStatus{State: "current", Helper: Version, Installed: installed, Mode: cfg.Mode}
	release, err := latestRelease(ctx, base)
	if err != nil {
		return nil, err
	}
	st.Latest = release.Version
	if !newer(release.Version, installed) {
		return st, nil
	}
	// Only an installed copy updates itself, never a developer's build.
	if cfg.Mode == "" || !apply {
		st.State = "available"
		return st, nil
	}
	// Download and check everything before touching anything.
	binary, err := release.asset(ctx, base, hostAsset(), maxBinary)
	if err != nil {
		return nil, err
	}
	var ext []byte
	if cfg.Mode == "unpacked" {
		if ext, err = release.asset(ctx, base, extensionZip, maxZip); err != nil {
			return nil, err
		}
	}
	if err := writeFileAtomic(filepath.Join(appDir(), binaryName()), binary, 0o755); err != nil {
		return nil, fmt.Errorf("can't replace the helper: %w", err)
	}
	if ext != nil {
		if err := unpackExtension(ext, filepath.Join(appDir(), "extension")); err != nil {
			return nil, fmt.Errorf("can't replace the extension: %w", err)
		}
	}
	cfg.Installed = release.Version
	if err := saveAppConfig(cfg); err != nil {
		return nil, err
	}
	logf("updated to %s", release.Version)
	st.State, st.Installed = "updated", release.Version
	return st, nil
}
