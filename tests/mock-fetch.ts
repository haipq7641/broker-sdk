export function mockFetch(
  implementation: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>,
) {
  return Object.assign(implementation, {
    preconnect() {
      throw new Error("mock fetch must not preconnect");
    },
  });
}
