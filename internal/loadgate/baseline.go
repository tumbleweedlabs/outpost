package loadgate

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"slices"
)

// Baseline holds the P95 latencies recorded per runner type. A budget is the
// recorded latency with headroom on top, so a gate on one kind of machine is
// never judged by numbers taken on another.
type Baseline struct {
	// Headroom multiplies a recorded P95 to give its budget (1.5 = +50%).
	Headroom float64 `json:"headroom"`
	// MinHeadroomMS is the least a budget may sit above its recorded P95, so
	// a very fast baseline is not failed by a millisecond of scheduler noise.
	MinHeadroomMS    float64                   `json:"min_headroom_ms"`
	TrackedEndpoints []string                  `json:"tracked_endpoints,omitempty"`
	Runners          map[string]RunnerBaseline `json:"runners"`
}

// RunnerBaseline is one runner type's recorded latencies.
type RunnerBaseline struct {
	RecordedAt    string             `json:"recorded_at"`
	Commit        string             `json:"commit,omitempty"`
	ListP95MS     float64            `json:"list_p95_ms"`
	SearchP95MS   float64            `json:"search_p95_ms"`
	EndpointP95MS map[string]float64 `json:"endpoint_p95_ms,omitempty"`
}

// Budgets are the P95 limits a gate run is held to.
type Budgets struct {
	Runner        string             `json:"runner"`
	ListP95MS     float64            `json:"list_p95_ms"`
	SearchP95MS   float64            `json:"search_p95_ms"`
	EndpointP95MS map[string]float64 `json:"endpoint_p95_ms,omitempty"`
}

// ErrNoBaseline reports that the runner type has no recorded baseline yet.
var ErrNoBaseline = errors.New("no latency baseline recorded for this runner")

// LoadBaseline reads a baseline file.
func LoadBaseline(path string) (Baseline, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return Baseline{}, fmt.Errorf("read latency baseline: %w", err)
	}
	var b Baseline
	if err := json.Unmarshal(raw, &b); err != nil {
		return Baseline{}, fmt.Errorf("parse latency baseline %s: %w", path, err)
	}
	if b.Headroom < 1 {
		return Baseline{}, fmt.Errorf("latency baseline %s: headroom %.2f must be at least 1", path, b.Headroom)
	}
	if b.MinHeadroomMS < 0 {
		return Baseline{}, fmt.Errorf("latency baseline %s: min_headroom_ms must not be negative", path)
	}
	return b, nil
}

// Budgets returns the latency budgets for runner.
func (b Baseline) Budgets(runner string) (Budgets, error) {
	rb, ok := b.Runners[runner]
	if !ok {
		return Budgets{}, fmt.Errorf("%w %q (known: %v)", ErrNoBaseline, runner, b.runnerNames())
	}
	if rb.ListP95MS <= 0 || rb.SearchP95MS <= 0 {
		return Budgets{}, fmt.Errorf("latency baseline for %q has a zero or negative P95", runner)
	}
	var endpointBudgets map[string]float64
	if len(rb.EndpointP95MS) > 0 {
		endpointBudgets = make(map[string]float64, len(rb.EndpointP95MS))
		for ep, recorded := range rb.EndpointP95MS {
			if recorded <= 0 {
				return Budgets{}, fmt.Errorf("latency baseline for %q endpoint %q has a zero or negative P95", runner, ep)
			}
			endpointBudgets[ep] = b.budget(recorded)
		}
	}
	return Budgets{
		Runner:        runner,
		ListP95MS:     b.budget(rb.ListP95MS),
		SearchP95MS:   b.budget(rb.SearchP95MS),
		EndpointP95MS: endpointBudgets,
	}, nil
}

func (b Baseline) budget(recorded float64) float64 {
	limit := max(recorded*b.Headroom, recorded+b.MinHeadroomMS)
	return math.Round(limit*100) / 100
}

func (b Baseline) runnerNames() []string {
	names := make([]string, 0, len(b.Runners))
	for name := range b.Runners {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}

// Record stores entry for runner, replacing an earlier one.
func (b *Baseline) Record(runner string, entry RunnerBaseline) {
	if b.Runners == nil {
		b.Runners = make(map[string]RunnerBaseline)
	}
	b.Runners[runner] = entry
}

// Save writes the baseline file with stable formatting.
func (b Baseline) Save(path string) error {
	raw, err := json.MarshalIndent(b, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(raw, '\n'), 0o644)
}
