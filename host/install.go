package main

// The helper is its own installer, so the one-line install and the Windows
// Install button only download this program and run "install". Everything goes
// in the user's own folders: no admin rights.

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var storeIDShape = regexp.MustCompile(`^[a-p]{32}$`)

func runSetup(args []string, out, errOut io.Writer) int {
	var err error
	switch args[0] {
	case "install":
		flags := flag.NewFlagSet("install", flag.ContinueOnError)
		flags.SetOutput(errOut)
		server := flags.String("server", "", "SLVPN address, for signing in")
		updates := flags.String("updates", "", "where to download new versions from")
		storeID := flags.String("store-id", "", "Chrome Web Store ID of the extension")
		helperOnly := flags.Bool("helper-only", false, "register the helper and leave the extension alone")
		if err := flags.Parse(args[1:]); err != nil {
			return 2
		}
		err = install(installOptions{Server: *server, Updates: *updates, StoreID: *storeID, HelperOnly: *helperOnly}, out)
	case "uninstall":
		err = uninstall(out)
	}
	if err != nil {
		fmt.Fprintln(errOut, "SLVPN:", err)
		return 1
	}
	return 0
}

type installOptions struct {
	Server, Updates, StoreID string
	HelperOnly               bool // a developer's build: the extension is loaded from the source folder
}

func install(o installOptions, out io.Writer) error {
	old := loadAppConfig()
	// Running the plain installer again keeps what an earlier one set up.
	if o.Server == "" {
		o.Server = old.Server
	}
	if o.Updates == "" {
		o.Updates = old.Updates
	}
	if o.StoreID == "" {
		o.StoreID = old.StoreID
	}
	o.Server = strings.TrimRight(o.Server, "/")
	if o.Server != "" {
		if err := checkBase(o.Server); err != nil {
			return err
		}
	}
	if o.Updates != "" {
		if err := checkBase(o.Updates); err != nil {
			return err
		}
	}
	if o.StoreID != "" && !storeIDShape.MatchString(o.StoreID) {
		return fmt.Errorf("%q is not a Chrome Web Store ID", o.StoreID)
	}
	dir := appDir()
	if dir == "" {
		return errors.New("can't find your user folder")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}

	// Copy ourselves into place.
	self, err := os.Executable()
	if err != nil {
		return err
	}
	data, err := os.ReadFile(self)
	if err != nil {
		return err
	}
	target := filepath.Join(dir, binaryName())
	if err := writeFileAtomic(target, data, 0o755); err != nil {
		return fmt.Errorf("can't put the helper in place: %w", err)
	}

	cfg := appConfig{Server: o.Server, Updates: o.Updates, StoreID: o.StoreID, Installed: Version}
	store := o.StoreID != "" && storeSupported()
	switch {
	case o.HelperOnly:
	case store:
		cfg.Mode = "store"
	default:
		cfg.Mode = "unpacked"
	}

	// The extension comes first: if it can't be downloaded, nothing that was
	// working is changed beyond the helper file.
	extDir := filepath.Join(dir, "extension")
	if cfg.Mode == "unpacked" {
		base := o.Updates
		if base == "" {
			base = defaultUpdates
		}
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
		defer cancel()
		release, err := latestRelease(ctx, base)
		if err != nil {
			return err
		}
		zipped, err := release.asset(ctx, base, extensionZip, maxZip)
		if err != nil {
			return err
		}
		if err := unpackExtension(zipped, extDir); err != nil {
			return err
		}
	}
	if err := saveAppConfig(cfg); err != nil {
		return err
	}

	origins := []string{"chrome-extension://" + extensionID + "/"}
	if o.StoreID != "" && o.StoreID != extensionID {
		origins = append(origins, "chrome-extension://"+o.StoreID+"/")
	}
	manifest, err := json.MarshalIndent(map[string]any{
		"name":            hostName,
		"description":     "SLVPN helper: per-site WireGuard tunnels",
		"path":            target,
		"type":            "stdio",
		"allowed_origins": origins,
	}, "", "  ")
	if err != nil {
		return err
	}
	if err := registerHelper(manifest); err != nil {
		return err
	}
	fmt.Fprintln(out, "Helper installed")

	switch cfg.Mode {
	case "store":
		if err := addStoreExtension(o.StoreID); err != nil {
			// The helper already trusts the store extension (allowed_origins above), so this step only
			// saves a press of Add to Chrome. macOS can refuse it (Terminal may not write into Chrome's
			// folder), and a refusal must not fail an install that otherwise worked.
			reportStoreStep(out, o.StoreID, err)
			break
		}
		fmt.Fprintln(out, "SLVPN added to Chrome")
		fmt.Fprintln(out)
		fmt.Fprintln(out, `Close Chrome, open it again, then press "Enable extension".`)
	case "unpacked":
		copied := copyToClipboard(extDir)
		if copied {
			fmt.Fprintln(out, "Extension unpacked, folder path copied")
		} else {
			fmt.Fprintln(out, "Extension unpacked")
		}
		fmt.Fprintln(out)
		fmt.Fprintln(out, "In Chrome, open chrome://extensions and:")
		fmt.Fprintln(out, "  1. Switch on Developer mode")
		fmt.Fprintln(out, "  2. Press Load unpacked")
		if copied {
			fmt.Fprintln(out, "  3. Paste, press Enter")
		} else {
			fmt.Fprintln(out, "  3. Pick this folder:")
		}
		fmt.Fprintln(out)
		fmt.Fprintln(out, "  "+extDir)
		fmt.Fprintln(out)
		fmt.Fprintln(out, "Already added? SLVPN updates itself from now on.")
	}
	return nil
}

// reportStoreStep words a failed "add SLVPN to Chrome for the person": the helper is installed, and
// the person finishes by opening the Web Store page themselves.
func reportStoreStep(out io.Writer, id string, err error) {
	fmt.Fprintf(out, "Could not add SLVPN to Chrome by itself: %v\n", err)
	fmt.Fprintln(out)
	fmt.Fprintln(out, "The helper is installed. To finish, open this page in Chrome and press Add to Chrome:")
	fmt.Fprintln(out, "  https://chromewebstore.google.com/detail/"+id)
	fmt.Fprintln(out)
	fmt.Fprintln(out, `Then press "Check again" in SLVPN.`)
}

func uninstall(out io.Writer) error {
	cfg := loadAppConfig()
	if err := unregisterHelper(); err != nil {
		return err
	}
	if cfg.StoreID != "" {
		if err := removeStoreExtension(cfg.StoreID); err != nil {
			return err
		}
	}
	dir := appDir()
	for _, name := range []string{"slvpn.json", "extension", hostName + ".json"} {
		if err := os.RemoveAll(filepath.Join(dir, name)); err != nil {
			return err
		}
	}
	removeBinary(filepath.Join(dir, binaryName()))
	fmt.Fprintln(out, "SLVPN helper removed. Remove the extension in chrome://extensions if it is still there.")
	return nil
}
