//go:build !windows

package main

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

// browserDirs are the profile folders that read helper registrations.
func browserDirs(goos string) (base string, browsers []string, err error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", nil, err
	}
	if goos == "darwin" {
		return filepath.Join(home, "Library", "Application Support"),
			[]string{"Google/Chrome", "Google/Chrome Beta", "Google/Chrome Dev", "Google/Chrome Canary", "Chromium", "BraveSoftware/Brave-Browser", "Microsoft Edge"}, nil
	}
	return filepath.Join(home, ".config"),
		[]string{"google-chrome", "google-chrome-beta", "chromium", "BraveSoftware/Brave-Browser", "microsoft-edge"}, nil
}

func registerHelper(manifest []byte) error { return registerHelperOn(runtime.GOOS, manifest) }

// registerHelperOn writes the registration for every browser that has a
// profile folder, and for Google Chrome even before its first start.
func registerHelperOn(goos string, manifest []byte) error {
	base, browsers, err := browserDirs(goos)
	if err != nil {
		return err
	}
	for i, b := range browsers {
		if _, err := os.Stat(filepath.Join(base, b)); err != nil && i > 0 {
			continue
		}
		dir := filepath.Join(base, b, "NativeMessagingHosts")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
		if err := writeFileAtomic(filepath.Join(dir, hostName+".json"), manifest, 0o644); err != nil {
			return err
		}
	}
	return nil
}

func unregisterHelper() error {
	base, browsers, err := browserDirs(runtime.GOOS)
	if err != nil {
		return err
	}
	for _, b := range browsers {
		if err := os.Remove(filepath.Join(base, b, "NativeMessagingHosts", hostName+".json")); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

// Chrome on Linux takes extra extensions only from system folders.
func storeSupported() bool { return runtime.GOOS == "darwin" }

func storeFile(id string) (string, error) {
	base, _, err := browserDirs("darwin")
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "Google", "Chrome", "External Extensions", id+".json"), nil
}

// addStoreExtension asks Chrome to fetch the extension from the Web Store at
// its next start; Chrome then asks the person to enable it.
func addStoreExtension(id string) error {
	path, err := storeFile(id)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	raw, err := json.Marshal(map[string]string{"external_update_url": storeUpdateURL})
	if err != nil {
		return err
	}
	return writeFileAtomic(path, raw, 0o644)
}

func removeStoreExtension(id string) error {
	path, err := storeFile(id)
	if err != nil {
		return err
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func copyToClipboard(text string) bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	cmd := exec.Command("pbcopy")
	cmd.Stdin = strings.NewReader(text)
	return cmd.Run() == nil
}

func replaceFile(from, to string) error { return os.Rename(from, to) }
func removeBinary(path string)          { _ = os.Remove(path) }
func removeOldBinary()                  {}
