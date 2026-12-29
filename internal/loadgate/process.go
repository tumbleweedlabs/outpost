package loadgate

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"
)

// stopGrace bounds how long a stopped child may take to exit before the gate
// kills it and reports the stop as a failure.
const stopGrace = 30 * time.Second

// child is a process the gate started and must stop.
type child struct {
	name string
	cmd  *exec.Cmd
	done chan error
}

func startChild(name string, cmd *exec.Cmd) (*child, error) {
	cmd.WaitDelay = 5 * time.Second
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start %s: %w", name, err)
	}
	c := &child{name: name, cmd: cmd, done: make(chan error, 1)}
	go func() { c.done <- cmd.Wait() }()
	return c, nil
}

func (c *child) pid() int { return c.cmd.Process.Pid }

// stop asks the process to shut down and waits for it to exit.
func (c *child) stop() error {
	select {
	case err := <-c.done:
		c.done <- err
		return fmt.Errorf("%s exited before it was stopped: %v", c.name, err)
	default:
	}
	_ = c.cmd.Process.Signal(syscall.SIGTERM)
	timer := time.NewTimer(stopGrace)
	defer timer.Stop()
	select {
	case err := <-c.done:
		c.done <- err
		var exit *exec.ExitError
		if err != nil && !errors.As(err, &exit) {
			return fmt.Errorf("wait for %s: %w", c.name, err)
		}
		if err != nil {
			return fmt.Errorf("%s exited with %v after SIGTERM", c.name, err)
		}
		return nil
	case <-timer.C:
		_ = c.cmd.Process.Kill()
		err := <-c.done
		c.done <- err
		return fmt.Errorf("%s did not exit within %s of SIGTERM", c.name, stopGrace)
	}
}

// fakeMail is the outpost-fakemail process the seeded Mail Account syncs from.
type fakeMail struct {
	*child
	IMAPAddr   string `json:"imap_addr"`
	SMTPAddr   string `json:"smtp_addr"`
	ControlURL string `json:"control_url"`
	Seeded     int    `json:"seeded"`
}

func startFakeMail(ctx context.Context, bin, user, password string, bulk int, logSink io.Writer) (*fakeMail, error) {
	cmd := exec.Command(bin,
		"-user", user,
		"-password", password,
		"-bulk-seed", fmt.Sprint(bulk),
	)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	cmd.Stderr = logSink
	c, err := startChild("outpost-fakemail", cmd)
	if err != nil {
		return nil, err
	}
	fm := &fakeMail{child: c}
	lines := make(chan string, 1)
	go func() {
		reader := bufio.NewReader(stdout)
		line, err := reader.ReadString('\n')
		if err == nil {
			lines <- line
		}
		close(lines)
		_, _ = io.Copy(logSink, reader)
	}()
	select {
	case line, ok := <-lines:
		if !ok {
			_ = c.stop()
			return nil, errors.New("outpost-fakemail exited before it reported its addresses")
		}
		if err := json.Unmarshal([]byte(line), fm); err != nil || fm.IMAPAddr == "" || fm.ControlURL == "" {
			_ = c.stop()
			return nil, fmt.Errorf("outpost-fakemail start line %q: %v", strings.TrimSpace(line), err)
		}
	case <-ctx.Done():
		_ = c.stop()
		return nil, ctx.Err()
	}
	return fm, nil
}

// instance is one running `outpost serve` process.
type instance struct {
	*child
	logs *LogWatcher
}

// serverEnv returns the parent environment without OUTPOST_* settings, so a
// developer's own configuration cannot leak into the gate's Instance.
func serverEnv(extra map[string]string) []string {
	var env []string
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "OUTPOST_") {
			env = append(env, kv)
		}
	}
	for k, v := range extra {
		env = append(env, k+"="+v)
	}
	return env
}

// startInstance runs the release binary and returns once it is accepting
// requests: when it has logged "listening" and /readyz answers 200. The
// returned duration runs from exec to that first 200.
func startInstance(ctx context.Context, bin string, env map[string]string, client *Client, logSink io.Writer) (*instance, time.Duration, error) {
	logs := NewLogWatcher(logSink)
	cmd := exec.Command(bin, "serve")
	cmd.Env = serverEnv(env)
	cmd.Stdout = logs
	cmd.Stderr = logs
	began := time.Now()
	c, err := startChild("outpost serve", cmd)
	if err != nil {
		return nil, 0, err
	}
	inst := &instance{child: c, logs: logs}
	select {
	case <-logs.Listening():
	case err := <-c.done:
		c.done <- err
		return inst, 0, fmt.Errorf("outpost serve exited before listening: %v", err)
	case <-ctx.Done():
		_ = c.stop()
		return inst, 0, ctx.Err()
	}
	if err := client.Ready(ctx); err != nil {
		return inst, 0, fmt.Errorf("readyz after listening: %w", err)
	}
	return inst, time.Since(began), nil
}

// freePort reserves a loopback port for the gate's Instance. The same port is
// reused by every start so the session cookie and public URL stay valid.
func freePort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	port := ln.Addr().(*net.TCPAddr).Port
	if err := ln.Close(); err != nil {
		return 0, err
	}
	return port, nil
}
