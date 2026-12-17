// V8 has already enabled profiling in this test worker. The simulated
// container client must still receive exactly its allowlisted environment.
if (process.argv[1]?.endsWith('/isolated.test.mts')) delete process.env.NODE_V8_COVERAGE;
