// Wall-clock bounds for tests. Shared CI runners are slower and noisier than a workstation, so
// there a bound is doubled; locally it is the bound the spec states.
export function bound(ms: number): number {
  return process.env.CI ? ms * 2 : ms;
}
