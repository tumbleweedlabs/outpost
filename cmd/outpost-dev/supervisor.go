package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	// The backend gets its own shutdown grace period, then a little more.
	backendStopTimeout = 13 * time.Second
	viteStopTimeout    = 5 * time.Second
	hostCheckInterval  = 10 * time.Second

	// The login service appends to one log file. Start over once it is this big.
	maxLogBytes = 20 << 20
)

// supervisor owns the two processes of a live Instance. Vite stays up for the
// whole run. The backend is rebuilt and replaced whenever its sources change.
type supervisor struct {
	cfg settings
	out *lineWriter

	host string

	backend     *exec.Cmd
	backendDone chan error
	vite        *exec.Cmd
	viteDone    chan error
}

func newSupervisor(cfg settings, out io.Writer) *supervisor {
	return &supervisor{cfg: cfg, out: &lineWriter{w: out}}
}

func (s *supervisor) logf(format string, args ...any) {
	fmt.Fprintf(s.out.prefixed("[dev] "), format+"\n", args...)
}

func (s *supervisor) run(ctx context.Context) error {
	if err := os.MkdirAll(s.cfg.binDir(), 0o750); err != nil {
		return err
	}
	trimLog(s.cfg.logPath())
	s.host = s.cfg.resolveHost()

	watch, err := newWatcher(s.cfg.Repo, s.logf)
	if err != nil {
		return err
	}
	defer watch.Close()

	if err := s.startVite(ctx); err != nil {
		return err
	}
	defer s.stopVite()
	defer s.stopBackend()

	s.refreshBackend(ctx, true)
	s.logf("live at %s (data in %s)", s.cfg.publicURL(s.host), s.cfg.DataDir)

	hostCheck := time.NewTicker(hostCheckInterval)
	defer hostCheck.Stop()
	for {
		select {
		case <-ctx.Done():
			s.logf("stopping")
			return nil
		case kinds := <-watch.Changes():
			if kinds&changeWebDeps != 0 {
				s.logf("web dependencies changed; reinstalling")
				s.stopVite()
				if err := s.startVite(ctx); err != nil {
					return err
				}
			}
			if kinds&changeBackend != 0 {
				s.refreshBackend(ctx, false)
			}
		case err := <-s.viteDone:
			s.vite, s.viteDone = nil, nil
			// Ctrl-C in a terminal reaches the children too. That is a normal stop.
			if ctx.Err() != nil {
				return nil
			}
			return fmt.Errorf("the web dev server stopped: %w", errOrExited(err))
		case err := <-s.backendDone:
			s.backend, s.backendDone = nil, nil
			if ctx.Err() != nil {
				return nil
			}
			s.logf("the backend stopped (%v). Save a Go file to rebuild it. If the data is newer than this checkout, run `make dev-restore`.", errOrExited(err))
		case <-hostCheck.C:
			if host := s.cfg.resolveHost(); host != s.host {
				s.host = host
				s.logf("network address changed; now live at %s", s.cfg.publicURL(host))
				s.stopBackend()
				s.startBackend()
			}
		}
	}
}

// refreshBackend builds the backend and swaps it in. A failed build leaves the
// running backend alone, so one bad edit never takes the Instance down.
func (s *supervisor) refreshBackend(ctx context.Context, first bool) {
	started := time.Now()
	next := filepath.Join(s.cfg.binDir(), "outpost.next")
	current := filepath.Join(s.cfg.binDir(), "outpost")
	build := exec.CommandContext(ctx, "go", "build", "-o", next, "./cmd/outpost")
	build.Dir = s.cfg.Repo
	if output, err := build.CombinedOutput(); err != nil {
		if ctx.Err() != nil {
			return
		}
		s.out.prefixed("[build] ").Write(output)
		if s.backend != nil {
			s.logf("build failed; the previous backend keeps running")
		} else {
			s.logf("build failed; fix the error and save to try again")
		}
		return
	}
	if !first && s.backend != nil && sameFile(next, current) {
		_ = os.Remove(next)
		return
	}
	s.stopBackend()
	if err := os.Rename(next, current); err != nil {
		s.logf("install the new backend: %v", err)
		return
	}
	if err := snapshotBeforeNewMigrations(s.cfg, s.logf); err != nil {
		s.logf("snapshot before new migrations failed; not starting the backend: %v", err)
		return
	}
	s.startBackend()
	if !first {
		s.logf("backend rebuilt and restarted in %s", time.Since(started).Round(100*time.Millisecond))
	}
}

func (s *supervisor) startBackend() {
	cmd := exec.Command(filepath.Join(s.cfg.binDir(), "outpost"), "serve")
	cmd.Dir = s.cfg.DataDir
	cmd.Env = backendEnv(os.Environ(), s.cfg, s.host)
	cmd.Stdout = s.out.prefixed("[api] ")
	cmd.Stderr = s.out.prefixed("[api] ")
	if err := cmd.Start(); err != nil {
		s.logf("start the backend: %v", err)
		return
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	s.backend, s.backendDone = cmd, done
}

func (s *supervisor) stopBackend() {
	if s.backend == nil {
		return
	}
	stopProcess(s.backend, s.backendDone, backendStopTimeout)
	s.backend, s.backendDone = nil, nil
}

func (s *supervisor) startVite(ctx context.Context) error {
	web := filepath.Join(s.cfg.Repo, "web")
	if webDepsStale(web) {
		s.logf("installing web dependencies")
		install := exec.CommandContext(ctx, "npm", "ci", "--no-audit", "--no-fund")
		install.Dir = web
		install.Stdout = s.out.prefixed("[npm] ")
		install.Stderr = s.out.prefixed("[npm] ")
		if err := install.Run(); err != nil {
			return fmt.Errorf("install web dependencies: %w", err)
		}
	}
	bind := "0.0.0.0"
	if s.cfg.Host == "localhost" {
		bind = "localhost"
	}
	cmd := exec.Command("node", filepath.Join("node_modules", "vite", "bin", "vite.js"),
		"--host", bind, "--port", fmt.Sprint(s.cfg.Port), "--strictPort")
	cmd.Dir = web
	cmd.Env = append(os.Environ(),
		"OUTPOST_DEV_BACKEND="+s.cfg.backendURL(),
		envHost+"="+s.host,
	)
	cmd.Stdout = s.out.prefixed("[web] ")
	cmd.Stderr = s.out.prefixed("[web] ")
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start the web dev server: %w", err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	s.vite, s.viteDone = cmd, done
	return nil
}

func (s *supervisor) stopVite() {
	if s.vite == nil {
		return
	}
	stopProcess(s.vite, s.viteDone, viteStopTimeout)
	s.vite, s.viteDone = nil, nil
}

// stopProcess asks a child to exit and waits for it, killing it after timeout.
func stopProcess(cmd *exec.Cmd, done <-chan error, timeout time.Duration) {
	_ = cmd.Process.Signal(syscall.SIGTERM)
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
		_ = cmd.Process.Kill()
		<-done
	}
}

// backendEnv builds the backend's environment. The runner decides the data
// folder and addresses; every other OUTPOST_ setting passes through, so storage
// or log settings exported in the shell still apply.
func backendEnv(base []string, cfg settings, host string) []string {
	env := make([]string, 0, len(base)+3)
	for _, entry := range base {
		name, _, _ := strings.Cut(entry, "=")
		switch name {
		case envDataDir, envHost, envPort, envBackendPort, "OUTPOST_DEV_BACKEND",
			"OUTPOST_DATA_DIR", "OUTPOST_LISTEN_ADDR", "OUTPOST_PUBLIC_URL":
			continue
		}
		env = append(env, entry)
	}
	return append(env,
		"OUTPOST_DATA_DIR="+cfg.DataDir,
		"OUTPOST_LISTEN_ADDR="+cfg.backendAddr(),
		"OUTPOST_PUBLIC_URL="+cfg.publicURL(host),
	)
}

// webDepsStale reports whether node_modules is missing or older than the lock file.
func webDepsStale(web string) bool {
	lock, err := os.Stat(filepath.Join(web, "package-lock.json"))
	if err != nil {
		return false
	}
	installed, err := os.Stat(filepath.Join(web, "node_modules", ".package-lock.json"))
	return err != nil || installed.ModTime().Before(lock.ModTime())
}

// trimLog empties the service log when it has grown large. The service
// appends, so writing carries on from the start of the file.
func trimLog(path string) {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() < maxLogBytes {
		return
	}
	if out, err := os.Stdout.Stat(); err != nil || !os.SameFile(info, out) {
		return
	}
	_ = os.Truncate(path, 0)
}

func sameFile(a, b string) bool {
	sumA, errA := fileSum(a)
	sumB, errB := fileSum(b)
	return errA == nil && errB == nil && bytes.Equal(sumA, sumB)
}

func fileSum(path string) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return nil, err
	}
	return hash.Sum(nil), nil
}

func errOrExited(err error) error {
	if err == nil {
		return errors.New("it exited")
	}
	return err
}

// lineWriter shares one output between the processes, one whole line at a
// time, each tagged with where it came from.
type lineWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (l *lineWriter) prefixed(prefix string) io.Writer {
	return &prefixWriter{parent: l, prefix: prefix}
}

type prefixWriter struct {
	parent *lineWriter
	prefix string
	mu     sync.Mutex
	rest   []byte
}

func (p *prefixWriter) Write(data []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.rest = append(p.rest, data...)
	for {
		end := bytes.IndexByte(p.rest, '\n')
		if end < 0 {
			return len(data), nil
		}
		line := p.rest[:end+1]
		p.parent.mu.Lock()
		_, err := io.WriteString(p.parent.w, p.prefix+string(line))
		p.parent.mu.Unlock()
		p.rest = p.rest[end+1:]
		if err != nil {
			return len(data), err
		}
	}
}
