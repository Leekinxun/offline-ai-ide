/**
 * Windows 7 / Chromium 108 Runtime Polyfills
 * Ensures compatibility for ECMAScript 2023+ APIs in legacy Chromium environments.
 */

// Array.prototype.toSorted (Chrome 110+)
if (!(Array.prototype as any).toSorted) {
  Object.defineProperty(Array.prototype, "toSorted", {
    value: function <T>(this: T[], compareFn?: (a: T, b: T) => number): T[] {
      return this.slice().sort(compareFn);
    },
    writable: true,
    configurable: true,
  });
}

// Array.prototype.toReversed (Chrome 110+)
if (!(Array.prototype as any).toReversed) {
  Object.defineProperty(Array.prototype, "toReversed", {
    value: function <T>(this: T[]): T[] {
      return this.slice().reverse();
    },
    writable: true,
    configurable: true,
  });
}

// Array.prototype.toSpliced (Chrome 110+)
if (!(Array.prototype as any).toSpliced) {
  Object.defineProperty(Array.prototype, "toSpliced", {
    value: function <T>(
      this: T[],
      start: number,
      deleteCount?: number,
      ...items: T[]
    ): T[] {
      const copy = this.slice();
      if (typeof deleteCount === "number") {
        copy.splice(start, deleteCount, ...items);
      } else {
        copy.splice(start);
      }
      return copy;
    },
    writable: true,
    configurable: true,
  });
}

// Object.groupBy (Chrome 117+)
if (typeof (Object as any).groupBy !== "function") {
  (Object as any).groupBy = function <T, K extends PropertyKey>(
    items: Iterable<T>,
    callbackFn: (item: T, index: number) => K
  ): Record<K, T[]> {
    const result = Object.create(null);
    let index = 0;
    for (const item of items) {
      const key = callbackFn(item, index++);
      if (key in result) {
        result[key].push(item);
      } else {
        result[key] = [item];
      }
    }
    return result;
  };
}

// Promise.withResolvers (Chrome 119+)
if (typeof (Promise as any).withResolvers !== "function") {
  (Promise as any).withResolvers = function <T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: any) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

// Mark Windows 7 / 8 / 8.1 (Windows NT 6.x) so CSS can disable CPU-heavy
// backdrop-filter Gaussian blur when running under --disable-gpu software rendering.
if (
  typeof navigator !== "undefined" &&
  typeof document !== "undefined" &&
  /Windows NT 6\.[0-3]/i.test(navigator.userAgent)
) {
  document.documentElement.dataset.legacyWindows = "true";
}
