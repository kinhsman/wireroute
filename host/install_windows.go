package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows/registry"
)

var helperKeys = []string{
	`Software\Google\Chrome\NativeMessagingHosts\`,
	`Software\Chromium\NativeMessagingHosts\`,
	`Software\Microsoft\Edge\NativeMessagingHosts\`,
	`Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\`,
}

const storeKey = `Software\Google\Chrome\Extensions\`

// registerHelper writes the registration file and points each browser's key in
// your user part of the registry at it.
func registerHelper(manifest []byte) error {
	path := filepath.Join(appDir(), hostName+".json")
	if err := writeFileAtomic(path, manifest, 0o644); err != nil {
		return err
	}
	for _, base := range helperKeys {
		k, _, err := registry.CreateKey(registry.CURRENT_USER, base+hostName, registry.SET_VALUE)
		if err != nil {
			return err
		}
		err = k.SetStringValue("", path)
		k.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

func deleteKey(path string) error {
	if err := registry.DeleteKey(registry.CURRENT_USER, path); err != nil && !errors.Is(err, registry.ErrNotExist) {
		return err
	}
	return nil
}

func unregisterHelper() error {
	for _, base := range helperKeys {
		if err := deleteKey(base + hostName); err != nil {
			return err
		}
	}
	return nil
}

func storeSupported() bool { return true }

// addStoreExtension asks Chrome to fetch the extension from the Web Store at
// its next start; Chrome then asks the person to enable it.
func addStoreExtension(id string) error {
	k, _, err := registry.CreateKey(registry.CURRENT_USER, storeKey+id, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	return k.SetStringValue("update_url", storeUpdateURL)
}

func removeStoreExtension(id string) error { return deleteKey(storeKey + id) }

func copyToClipboard(text string) bool {
	cmd := exec.Command("clip.exe")
	cmd.Stdin = strings.NewReader(text)
	return cmd.Run() == nil
}

// replaceFile renames from over to. Windows won't overwrite a program that is
// running, but lets it be renamed out of the way; it is deleted at the next
// start.
func replaceFile(from, to string) error {
	if err := os.Rename(from, to); err == nil {
		return nil
	}
	old := to + ".old"
	_ = os.Remove(old)
	if _, err := os.Stat(old); err == nil {
		old = to + ".older"
		_ = os.Remove(old)
	}
	if err := os.Rename(to, old); err != nil {
		return err
	}
	if err := os.Rename(from, to); err != nil {
		_ = os.Rename(old, to)
		return err
	}
	return nil
}

func removeBinary(path string) {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		_ = os.Rename(path, path+".old") // still running; gone at the next install
	}
}

func removeOldBinary() {
	path := filepath.Join(appDir(), binaryName())
	_ = os.Remove(path + ".old")
	_ = os.Remove(path + ".older")
}
