(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// A developer's own agy setting must not reach the child environment under test.
delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
