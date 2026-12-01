package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
)

const (
	// The backend gets its own shutdown grace period, then a little more.
	backendStopTimeout = 13 * time.Second
	viteStopTimeout    = 5 * time.Second
	hostCheckInterval  = 10 * time.Second

	// A backend that stops by itself is started again: at once when it had
	// been up for a while, and more and more slowly when it keeps failing.
	backendSettled  = 10 * time.Second
	backendRetryMin = time.Second
	backendRetryMax = time.Minute

	// The login service appends to one log file. Start over once it is this big.
	maxLogBytes = 20 << 20
)

// supervisor owns the two processes of a live Instance. Vite stays up for the
// whole run. The backend is rebuilt and replaced whenever its sources change.
type supervisor struct {
	cfg settings
	out *lineWriter

	host string

	backend        *exec.Cmd
	backendDone    chan error
	backendStarted time.Time
	// installed is set once this run has put a backend binary in place that
	// is cleared to start: its migrations are covered by a snapshot.
	installed  bool
	retry      <-chan time.Time
	retryDelay time.Duration

	vite     *exec.Cmd
	viteDone chan error
	// certRenewAt is when the server certificate Vite was started with is due
	// to be issued again.
	certRenewAt time.Time
	// certProblem is the last renewal failure logged, so it is logged once.
	certProblem string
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
	// One runner per data folder. Two would overwrite each other's backend binary.
	lock, err := db.LockDataDir(s.cfg.stateDir())
	if err != nil {
		return fmt.Errorf("a live Instance is already running on %s (the login service, or `make dev` in another terminal): %w", s.cfg.DataDir, err)
	}
	defer lock.Close()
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
	s.logf("the address uses a self-signed certificate; trust %s once on a device to stop its browser warning", s.cfg.authorityCertPath())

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
			delay := s.retryLater(time.Since(s.backendStarted))
			s.logf("the backend stopped (%v); starting it again in %s. If the data is newer than this checkout, run `make dev-restore`.", errOrExited(err), delay)
		case <-s.retry:
			s.retry = nil
			switch {
			case s.backend != nil:
			case s.installed:
				s.startBackend()
			default:
				s.refreshBackend(ctx, true)
			}
		case <-hostCheck.C:
			host := s.cfg.resolveHost()
			if host == s.host && time.Now().Before(s.certRenewAt) {
				continue
			}
			// Vite reads the certificate when it starts, and the certificate
			// names the address, so a new one of either starts Vite again. The
			// certificate is made ready first: when that fails, the Instance
			// stays up as it is and the next check tries again.
			if _, err := ensureCertificate(s.cfg, host, time.Now()); err != nil {
				if problem := err.Error(); problem != s.certProblem {
					s.certProblem = problem
					s.logf("cannot renew the HTTPS certificate, so the web dev server keeps the one it has: %v", err)
				}
				continue
			}
			s.certProblem = ""
			moved := host != s.host
			s.host = host
			s.stopVite()
			if err := s.startVite(ctx); err != nil {
				return err
			}
			if moved {
				s.logf("network address changed; now live at %s", s.cfg.publicURL(host))
				// Only a backend that is running moves to the new address. One
				// that is held back, or waiting to be retried, picks it up when
				// it starts.
				if s.backend != nil {
					s.stopBackend()
					s.startBackend()
				}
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
	migrations, ok := s.build(ctx, next)
	if !ok {
		return
	}
	if !first && s.backend != nil && sameFile(next, current) {
		_ = os.Remove(next)
		return
	}
	// The new binary goes in place only once its migrations are covered by a
	// snapshot. Until then the binary on disk is the previous one, so nothing
	// that restarts the backend can run a migration with no snapshot.
	s.stopBackend()
	err := snapshotBeforeNewMigrations(s.cfg, migrations, s.logf)
	if err == nil {
		err = os.Rename(next, current)
	}
	if err != nil {
		_ = os.Remove(next)
		if s.installed {
			s.logf("could not put the new backend in place; the previous one keeps running: %v", err)
			s.startBackend()
		} else {
			// Most often another Outpost has the data folder. Keep trying, so
			// the Instance comes up by itself once that one stops.
			s.logf("could not put the backend in place; trying again in %s: %v", s.retryLater(0), err)
		}
		return
	}
	s.installed = true
	s.startBackend()
	if !first {
		s.logf("backend rebuilt and restarted in %s", time.Since(started).Round(100*time.Millisecond))
	}
}

// build compiles the backend to path and returns the migrations in it. The
// list is read from the checkout before and after the build. If a branch
// switch changed it in between, the build runs again, so the list always
// matches the binary.
func (s *supervisor) build(ctx context.Context, path string) ([]string, bool) {
	for range 3 {
		before, err := migrationNames(s.cfg.Repo)
		if err != nil {
			s.logf("read the migrations: %v", err)
			return nil, false
		}
		build := exec.CommandContext(ctx, "go", "build", "-o", path, "./cmd/outpost")
		build.Dir = s.cfg.Repo
		if output, err := build.CombinedOutput(); err != nil {
			if ctx.Err() != nil {
				return nil, false
			}
			s.out.prefixed("[build] ").Write(output)
			if s.backend != nil {
				s.logf("build failed; the previous backend keeps running")
			} else {
				s.logf("build failed; fix the error and save to try again")
			}
			return nil, false
		}
		after, err := migrationNames(s.cfg.Repo)
		if err != nil {
			s.logf("read the migrations: %v", err)
			return nil, false
		}
		if slices.Equal(before, after) {
			return after, true
		}
	}
	_ = os.Remove(path)
	s.logf("the migrations kept changing during the build; save a Go file once the checkout has settled")
	return nil, false
}

// retryLater schedules another try at starting the backend and returns how
// long from now. uptime is how long the backend ran before it stopped.
func (s *supervisor) retryLater(uptime time.Duration) time.Duration {
	s.retryDelay = nextRetryDelay(s.retryDelay, uptime)
	s.retry = time.After(s.retryDelay)
	return s.retryDelay
}

// nextRetryDelay says how long to wait before starting a backend that stopped
// by itself. previous is the last delay used and uptime how long it had run.
func nextRetryDelay(previous, uptime time.Duration) time.Duration {
	if uptime >= backendSettled || previous <= 0 {
		return backendRetryMin
	}
	return min(previous*2, backendRetryMax)
}

func (s *supervisor) startBackend() {
	s.retry = nil
	s.backendStarted = time.Now()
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
	renewAt, err := ensureCertificate(s.cfg, s.host, time.Now())
	if err != nil {
		return fmt.Errorf("prepare the HTTPS certificate: %w", err)
	}
	s.certRenewAt = renewAt
	bind := "0.0.0.0"
	if s.cfg.Host == "localhost" {
		bind = "localhost"
	} else if ip := net.ParseIP(s.cfg.Host); ip != nil && ip.To4() == nil {
		bind = "::"
	}
	cmd := exec.Command("node", filepath.Join("node_modules", "vite", "bin", "vite.js"),
		"--host", bind, "--port", fmt.Sprint(s.cfg.Port), "--strictPort")
	cmd.Dir = web
	cmd.Env = append(os.Environ(),
		"OUTPOST_DEV_BACKEND="+s.cfg.backendURL(),
		envHost+"="+s.host,
		"OUTPOST_DEV_TLS_CERT="+s.cfg.serverCertPath(),
		"OUTPOST_DEV_TLS_KEY="+s.cfg.serverKeyPath(),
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
// folder and addresses, and Vite answers HTTPS in front of a plain-HTTP
// backend; every other OUTPOST_ setting passes through, so storage or log
// settings exported in the shell still apply.
func backendEnv(base []string, cfg settings, host string) []string {
	env := make([]string, 0, len(base)+3)
	for _, entry := range base {
		name, _, _ := strings.Cut(entry, "=")
		switch name {
		case envDataDir, envHost, envPort, envBackendPort, "OUTPOST_DEV_BACKEND",
			"OUTPOST_DATA_DIR", "OUTPOST_LISTEN_ADDR", "OUTPOST_PUBLIC_URL",
			"OUTPOST_TLS_CERT_FILE", "OUTPOST_TLS_KEY_FILE", "OUTPOST_TRUSTED_PROXIES":
			continue
		}
		env = append(env, entry)
	}
	return append(env,
		"OUTPOST_DATA_DIR="+cfg.DataDir,
		"OUTPOST_LISTEN_ADDR="+cfg.backendAddr(),
		"OUTPOST_PUBLIC_URL="+cfg.publicURL(host),
		// Vite is the only client of the loopback backend. It says which
		// requests arrived over HTTPS and from where (web/vite.config.ts).
		"OUTPOST_TRUSTED_PROXIES=127.0.0.1,::1",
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
