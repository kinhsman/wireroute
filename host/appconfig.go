package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
)

const (
	hostName       = "com.wireroute.host"
	extensionID    = "kbmajebcnniiphhhhhgafeipmpibcnjc" // from the key in manifest.json
	defaultUpdates = "https://github.com/kinhsman/wireroute/releases/latest/download"
	extensionZip   = "slvpn-extension.zip"
	storeUpdateURL = "https://clients2.google.com/service/update2/crx"
)

// appConfig is what the installer leaves next to the helper.
type appConfig struct {
	Server    string `json:"server,omitempty"`    // the SLVPN address, for sign-in; "" for manual servers only
	Updates   string `json:"updates,omitempty"`   // where new versions are downloaded from
	Mode      string `json:"mode,omitempty"`      // "store": Chrome updates the extension; "unpacked": the helper does
	StoreID   string `json:"storeId,omitempty"`   // the Chrome Web Store listing, once there is one
	Installed string `json:"installed,omitempty"` // newest version put in place, which may be ahead of the one running
}

// appDir is the folder the installed helper, its settings and the unpacked
// extension live in.
func appDir() string {
	if runtime.GOOS == "windows" {
		if base := os.Getenv("LOCALAPPDATA"); base != "" {
			return filepath.Join(base, "SLVPN")
		}
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	if runtime.GOOS == "darwin" {
		return filepath.Join(home, "Library", "Application Support", "SLVPN")
	}
	return filepath.Join(home, ".local", "share", "slvpn")
}

func binaryName() string {
	if runtime.GOOS == "windows" {
		return "slvpn-host.exe"
	}
	return "slvpn-host"
}

func appConfigPath() string { return filepath.Join(appDir(), "slvpn.json") }

func loadAppConfig() appConfig {
	var c appConfig
	if raw, err := os.ReadFile(appConfigPath()); err == nil {
		_ = json.Unmarshal(raw, &c)
	}
	return c
}

func saveAppConfig(c appConfig) error {
	raw, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(appConfigPath(), append(raw, '\n'), 0o600)
}

// writeFileAtomic never leaves a half-written file behind.
func writeFileAtomic(path string, data []byte, mode os.FileMode) error {
	tmp := path + ".new"
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	if err := os.Chmod(tmp, mode); err != nil {
		return err
	}
	return replaceFile(tmp, path)
}
