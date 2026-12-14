// Test-only fixtures for Coordination's B1 crash and replay matrix. B1 itself is not built yet.
export const B1_MATRIX_SHA256 = "44abf906cbe0d87b45f4fcadd90b9ee46cf8a946e7e990279d023d70f967e108";

export const B1_FIXTURE_VERSION = 1;

export const B1_CASES = [
  "I1",
  "I2",
  "I3",
  "I4",
  "T1",
  "T2",
  "T3",
  "T4",
  "T5",
  "T6",
  "T7",
  "C1",
  "C2",
  "C3",
  "C4",
  "C5",
  "C6",
  "C7",
] as const;

export type B1Case = (typeof B1_CASES)[number];
