package main

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unicode/utf8"
)

const (
	dotenvOpenFence  = "# >>> lando:dotenv >>>"
	dotenvCloseFence = "# <<< lando:dotenv <<<"
)

// seedDotenvStub prepends the example to a fence-only .env under the scaffold
// lock. Missing inputs are silent no-ops; an unreadable or invalid UTF-8 example
// fails, because skipping it would leave .env without the example's APP_KEY=.
func seedDotenvStub(s *scaffold) error {
	dotenv := filepath.Join(s.appRoot, ".env")
	stub, _, err := readScaffoldDotenv(dotenv)
	if err != nil {
		return fmt.Errorf("create-project could not read .env: %w", err)
	}
	if !isDotenvStub(stub) {
		return nil
	}

	seed, present, err := readScaffoldDotenvSeed(filepath.Join(s.appRoot, ".env.example"))
	if err != nil {
		return fmt.Errorf("create-project could not read .env.example: %w", err)
	}
	if !present || seed == "" {
		return nil
	}
	separator := "\n\n"
	if strings.HasSuffix(seed, "\n") {
		separator = "\n"
	}
	candidate := seed + separator + stub

	// The scaffold lock does not cover edits made by other programs.
	current, mode, err := readScaffoldDotenv(dotenv)
	if err != nil {
		return fmt.Errorf("create-project could not re-read .env: %w", err)
	}
	if current != stub {
		return nil
	}
	if err := writeScaffoldRecord(dotenv, []byte(candidate), mode); err != nil {
		return fmt.Errorf("create-project could not seed .env: %w", err)
	}
	s.point("dotenv-seeded")
	return nil
}

func isDotenvStub(text string) bool {
	lines := strings.Split(strings.TrimSuffix(text, "\n"), "\n")
	last := len(lines) - 1
	if last < 1 {
		return false
	}
	// Both LF and CRLF line endings describe the same stub.
	fence := func(line string) string { return strings.TrimSuffix(line, "\r") }
	if fence(lines[0]) != dotenvOpenFence || fence(lines[last]) != dotenvCloseFence {
		return false
	}
	for _, line := range lines[1:last] {
		if fence(line) == dotenvOpenFence || fence(line) == dotenvCloseFence {
			return false
		}
	}
	return true
}

// readScaffoldDotenvSeed reads .env.example for stub seeding. A missing or
// non-regular file is absent; an unreadable file or invalid UTF-8 fails.
func readScaffoldDotenvSeed(path string) (text string, present bool, err error) {
	initial, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	if !initial.Mode().IsRegular() {
		return "", false, nil
	}
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ELOOP) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	defer func() { err = errors.Join(err, file.Close()) }()
	info, err := file.Stat()
	if err != nil {
		return "", false, err
	}
	if !info.Mode().IsRegular() || !os.SameFile(initial, info) {
		return "", false, nil
	}
	data, err := io.ReadAll(file)
	if err != nil {
		return "", false, err
	}
	if !utf8.Valid(data) {
		return "", false, fmt.Errorf("%s is not valid UTF-8", path)
	}
	return string(data), true, nil
}

func readScaffoldDotenv(path string) (text string, mode fs.FileMode, err error) {
	initial, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return "", 0, nil
	}
	if err != nil {
		return "", 0, err
	}
	if !initial.Mode().IsRegular() {
		return "", 0, nil
	}
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ELOOP) {
		return "", 0, nil
	}
	if err != nil {
		return "", 0, err
	}
	defer func() { err = errors.Join(err, file.Close()) }()
	info, err := file.Stat()
	if err != nil {
		return "", 0, err
	}
	if !info.Mode().IsRegular() || !os.SameFile(initial, info) {
		return "", 0, nil
	}
	data, err := io.ReadAll(file)
	if err != nil {
		return "", 0, err
	}
	if !utf8.Valid(data) {
		return "", 0, nil
	}
	return string(data), info.Mode(), nil
}
