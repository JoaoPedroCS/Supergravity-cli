(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// A developer's own agy setting must not reach the child environment under test.
delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;

// A developer's shell that disables color must not change in-process renders. Tests that
// want no color set NO_COLOR themselves (vi.stubEnv or an explicit env object).
delete process.env.NO_COLOR;
if (process.env.FORCE_COLOR === "0") delete process.env.FORCE_COLOR;
if (process.env.TERM === "dumb") delete process.env.TERM;
