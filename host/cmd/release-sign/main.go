// Command release-sign writes a release's update list and signs it, so
// installed helpers will accept it.
//
//	release-sign -key <file> -new                     make a signing key, print its public half
//	release-sign -key <file> -public                  print the public half
//	release-sign -key <file> -version 2.0.0 -dir out  write out/update.json and out/update.json.sig
//
// The key file must stay outside the repository and be backed up: without it
// installed copies can't be updated.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func main() {
	keyPath := flag.String("key", "", "signing key file")
	create := flag.Bool("new", false, "make a new key")
	public := flag.Bool("public", false, "print the public key")
	version := flag.String("version", "", "release version")
	dir := flag.String("dir", "", "folder with the release files")
	flag.Parse()
	if err := run(*keyPath, *create, *public, *version, *dir); err != nil {
		fmt.Fprintln(os.Stderr, "release-sign:", err)
		os.Exit(1)
	}
}

func run(keyPath string, create, public bool, version, dir string) error {
	if keyPath == "" {
		return fmt.Errorf("-key is required")
	}
	if create {
		if err := os.MkdirAll(filepath.Dir(keyPath), 0o700); err != nil {
			return err
		}
		_, priv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			return err
		}
		// O_EXCL: an existing key is never overwritten.
		f, err := os.OpenFile(keyPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return err
		}
		defer f.Close()
		if _, err := fmt.Fprintln(f, base64.StdEncoding.EncodeToString(priv.Seed())); err != nil {
			return err
		}
	}
	raw, err := os.ReadFile(keyPath)
	if err != nil {
		return err
	}
	seed, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(raw)))
	if err != nil || len(seed) != ed25519.SeedSize {
		return fmt.Errorf("%s is not a signing key", keyPath)
	}
	priv := ed25519.NewKeyFromSeed(seed)
	if create || public {
		fmt.Println(base64.StdEncoding.EncodeToString(priv.Public().(ed25519.PublicKey)))
		return nil
	}
	if version == "" || dir == "" {
		return fmt.Errorf("-version and -dir are required")
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	assets := map[string]string{}
	for _, e := range entries {
		if e.IsDir() || strings.HasPrefix(e.Name(), "update.json") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			return err
		}
		sum := sha256.Sum256(data)
		assets[e.Name()] = hex.EncodeToString(sum[:])
	}
	list, err := json.MarshalIndent(map[string]any{"version": version, "assets": assets}, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "update.json"), list, 0o644); err != nil {
		return err
	}
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, list))
	return os.WriteFile(filepath.Join(dir, "update.json.sig"), []byte(sig+"\n"), 0o644)
}
