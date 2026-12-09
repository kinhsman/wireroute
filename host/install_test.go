//go:build linux

package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
)

// fakeRelease is a download address with a signed release on it.
type fakeRelease struct {
	mu    sync.Mutex
	files map[string][]byte
	key   ed25519.PrivateKey
	url   string
}

func newFakeRelease(t *testing.T) *fakeRelease {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	old := updateKey
	updateKey = base64.StdEncoding.EncodeToString(pub)
	r := &fakeRelease{key: priv}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
		r.mu.Lock()
		defer r.mu.Unlock()
		body, ok := r.files[strings.TrimPrefix(q.URL.Path, "/")]
		if !ok {
			http.NotFound(w, q)
			return
		}
		w.Write(body)
	}))
	r.url = srv.URL
	t.Cleanup(func() { srv.Close(); updateKey = old })
	return r
}

func zipOf(t *testing.T, files map[string]string) []byte {
	var b bytes.Buffer
	z := zip.NewWriter(&b)
	for name, body := range files {
		w, err := z.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		io.WriteString(w, body)
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func (r *fakeRelease) publish(version string, files map[string][]byte) {
	assets := map[string]string{}
	for name, body := range files {
		sum := sha256.Sum256(body)
		assets[name] = hex.EncodeToString(sum[:])
	}
	list, _ := json.Marshal(releaseManifest{Version: version, Assets: assets})
	r.mu.Lock()
	defer r.mu.Unlock()
	r.files = map[string][]byte{"update.json": list, "update.json.sig": []byte(base64.StdEncoding.EncodeToString(ed25519.Sign(r.key, list)))}
	for name, body := range files {
		r.files[name] = body
	}
}

func (r *fakeRelease) replace(name string, body []byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.files[name] = body
}

func read(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func files(t *testing.T, dir string) (out []string) {
	filepath.Walk(dir, func(p string, i os.FileInfo, err error) error {
		if err == nil && !i.IsDir() {
			rel, _ := filepath.Rel(dir, p)
			out = append(out, rel)
		}
		return nil
	})
	slices.Sort(out)
	return
}

func TestInstallThenUpdateThenRemove(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	r := newFakeRelease(t)
	v1 := zipOf(t, map[string]string{"manifest.json": `{"version":"` + Version + `"}`, "popup/popup.js": "one", "old.js": "gone later"})
	r.publish(Version, map[string][]byte{hostAsset(): []byte("helper one"), extensionZip: v1})

	var out, errOut bytes.Buffer
	if code := runSetup([]string{"install", "--server", "https://vpn.example.com/", "--updates", r.url}, &out, &errOut); code != 0 {
		t.Fatalf("install: %d %s", code, errOut.String())
	}
	for _, want := range []string{"Helper installed", "Extension unpacked", "Switch on Developer mode", "Press Load unpacked"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("output lacks %q:\n%s", want, out.String())
		}
	}
	dir := appDir()
	ext := filepath.Join(dir, "extension")
	bin := filepath.Join(dir, binaryName())
	if got := files(t, ext); !slices.Equal(got, []string{"manifest.json", "old.js", "popup/popup.js"}) {
		t.Fatalf("extension files: %v", got)
	}
	if st, err := os.Stat(bin); err != nil || st.Mode().Perm() != 0o755 {
		t.Fatalf("helper: %v %v", st, err)
	}
	if got := loadAppConfig(); got != (appConfig{Server: "https://vpn.example.com", Updates: r.url, Mode: "unpacked", Installed: Version}) {
		t.Fatalf("settings: %+v", got)
	}
	reg := filepath.Join(home, ".config/google-chrome/NativeMessagingHosts", hostName+".json")
	var manifest struct {
		Path    string   `json:"path"`
		Origins []string `json:"allowed_origins"`
	}
	if err := json.Unmarshal([]byte(read(t, reg)), &manifest); err != nil || manifest.Path != bin ||
		!slices.Equal(manifest.Origins, []string{"chrome-extension://" + extensionID + "/"}) {
		t.Fatalf("registration: %+v %v", manifest, err)
	}

	update := func(apply bool) (*UpdateStatus, error) { return runUpdate(context.Background(), apply) }
	if st, err := update(true); err != nil || st.State != "current" || st.Latest != Version {
		t.Fatalf("nothing newer: %+v %v", st, err)
	}

	v2 := zipOf(t, map[string]string{"manifest.json": `{"version":"99.0.0"}`, "popup/popup.js": "two", "new.js": "new"})
	release := map[string][]byte{hostAsset(): []byte("helper two"), extensionZip: v2}
	untouched := func(why string) {
		t.Helper()
		if read(t, filepath.Join(ext, "popup/popup.js")) != "one" || read(t, bin) == "helper two" || loadAppConfig().Installed != Version {
			t.Fatalf("%s: something was changed", why)
		}
	}
	r.publish("99.0.0", release)
	if st, err := update(false); err != nil || st.State != "available" || st.Latest != "99.0.0" {
		t.Fatalf("looking only: %+v %v", st, err)
	}
	untouched("looking only")

	// Someone who can change the downloads but lacks the key gets nowhere.
	r.replace("update.json", bytes.Replace([]byte(read(t, filepath.Join(ext, "manifest.json"))), nil, nil, 0))
	if _, err := update(true); err == nil || !strings.Contains(err.Error(), "signature") {
		t.Fatalf("changed list: %v", err)
	}
	untouched("changed list")
	r.publish("99.0.0", release)
	r.replace(extensionZip, zipOf(t, map[string]string{"manifest.json": "{}", "evil.js": "x"}))
	if _, err := update(true); err == nil || !strings.Contains(err.Error(), "checksum") {
		t.Fatalf("changed file: %v", err)
	}
	untouched("changed file")

	// A signed zip still can't write outside the extension folder.
	r.publish("99.0.0", map[string][]byte{hostAsset(): []byte("helper two"), extensionZip: zipOf(t, map[string]string{"manifest.json": "{}", "../escape.js": "x"})})
	if _, err := update(true); err == nil {
		t.Fatal("a file outside the folder was accepted")
	}
	if _, err := os.Stat(filepath.Join(dir, "escape.js")); err == nil {
		t.Fatal("wrote outside the extension folder")
	}
	if read(t, filepath.Join(ext, "popup/popup.js")) != "one" {
		t.Fatal("bad zip changed the extension")
	}

	r.publish("99.0.0", release)
	st, err := update(true)
	if err != nil || st.State != "updated" || st.Installed != "99.0.0" || st.Mode != "unpacked" {
		t.Fatalf("update: %+v %v", st, err)
	}
	if read(t, bin) != "helper two" || read(t, filepath.Join(ext, "popup/popup.js")) != "two" {
		t.Fatal("new files not in place")
	}
	if got := files(t, ext); !slices.Equal(got, []string{"manifest.json", "new.js", "popup/popup.js"}) {
		t.Fatalf("extension files after update: %v", got)
	}
	// The running helper is still the old one; it doesn't download again.
	if st, err := update(true); err != nil || st.State != "current" || st.Installed != "99.0.0" || st.Helper != Version {
		t.Fatalf("second look: %+v %v", st, err)
	}
	// An older release is never installed over a newer one.
	r.publish("1.0.0", map[string][]byte{hostAsset(): []byte("ancient"), extensionZip: v1})
	if st, err := update(true); err != nil || st.State != "current" || read(t, bin) != "helper two" {
		t.Fatalf("older release: %+v %v", st, err)
	}

	if code := runSetup([]string{"uninstall"}, &out, &errOut); code != 0 {
		t.Fatalf("uninstall: %s", errOut.String())
	}
	for _, p := range []string{reg, bin, ext, appConfigPath()} {
		if _, err := os.Stat(p); err == nil {
			t.Errorf("left behind: %s", p)
		}
	}
}

func TestInstallRefusesBadInput(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	r := newFakeRelease(t)
	for _, args := range [][]string{
		{"install", "--server", "http://vpn.example.com"},
		{"install", "--updates", "ftp://x.example"},
		{"install", "--store-id", "../../x", "--updates", r.url},
		{"install", "--updates", r.url}, // nothing published there
	} {
		var out, errOut bytes.Buffer
		if code := runSetup(args, &out, &errOut); code == 0 {
			t.Errorf("%v was accepted: %s", args, out.String())
		}
	}
	if _, err := os.Stat(appConfigPath()); err == nil {
		t.Error("a failed install saved settings")
	}
}

func TestMacRegistrationPaths(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	if err := registerHelperOn("darwin", []byte("{}")); err != nil {
		t.Fatal(err)
	}
	if got := files(t, home); !slices.Equal(got, []string{"Library/Application Support/Google/Chrome/NativeMessagingHosts/com.wireroute.host.json"}) {
		t.Fatalf("only Chrome when no other browser is there: %v", got)
	}
	id := strings.Repeat("a", 32)
	if err := addStoreExtension(id); err != nil {
		t.Fatal(err)
	}
	got := read(t, filepath.Join(home, "Library/Application Support/Google/Chrome/External Extensions", id+".json"))
	if got != `{"external_update_url":"https://clients2.google.com/service/update2/crx"}` {
		t.Fatalf("store file: %s", got)
	}
	if err := removeStoreExtension(id); err != nil {
		t.Fatal(err)
	}
}

func TestVersionOrder(t *testing.T) {
	for _, c := range [][2]string{{"2.0.1", "2.0.0"}, {"2.0.10", "2.0.9"}, {"2.1", "2.0.9"}, {"10.0.0", "9.9.9"}} {
		if !newer(c[0], c[1]) || newer(c[1], c[0]) {
			t.Errorf("%s should come after %s", c[0], c[1])
		}
	}
	if newer("2.0.0", "2.0") || newer("2.0", "2.0.0") {
		t.Error("2.0 and 2.0.0 are the same")
	}
}

// A refused "add to Chrome" step (macOS can block Terminal from Chrome's folder) must leave the person a
// working path: the store page, and nothing that reads as a failed install.
func TestReportStoreStepPointsToTheStorePage(t *testing.T) {
	var out bytes.Buffer
	id := strings.Repeat("a", 32)
	reportStoreStep(&out, id, errors.New("operation not permitted"))
	got := out.String()
	for _, want := range []string{"operation not permitted", "The helper is installed", "https://chromewebstore.google.com/detail/" + id, "Check again"} {
		if !strings.Contains(got, want) {
			t.Errorf("output lacks %q:\n%s", want, got)
		}
	}
}
