// Compiles a dart2wasm-generated main module from `source` which can then
// be instantiated via the `instantiate` method.
//
// `source` needs to be a `Response` object (or promise thereof) e.g. created
// via the `fetch()` JS API.
export async function compileStreaming(source) {
  const builtins = {builtins: ['js-string'], importedStringConstants: ''};
  return new CompiledApp(
      await _compileStreaming(source, builtins), builtins);
}

// Compiles a dart2wasm-generated wasm module from `bytes` which is then
// instantiable via the `instantiate` method.
export async function compile(bytes) {
  const builtins = {builtins: ['js-string'], importedStringConstants: ''};
  return new CompiledApp(await WebAssembly.compile(bytes, builtins), builtins);
}

let _isCompileStreamingSupported;
async function _compileStreaming(source, builtins) {
  _isCompileStreamingSupported ??= WebAssembly.compileStreaming(
    new Response(
      new Uint8Array([0,97,115,109,1,0,0,0,1,4,1,96,0,0,2,23,1,14,119,97,115,109,58,106,115,45,115,116,114,105,110,103,4,99,97,115,116,0,0]),
      {headers: {'Content-Type': 'application/wasm'}},
    ),
    builtins,
  ).then(() => false, (e) => e instanceof WebAssembly.CompileError);
  if (await _isCompileStreamingSupported) {
    return WebAssembly.compileStreaming(source, builtins);
  }
  return WebAssembly.compile(await (await source).arrayBuffer(), builtins);
}

class CompiledApp {
  constructor(module, builtins) {
    this.module = module;
    this.builtins = builtins;
  }

  // The second argument is an options object containing:
  // `loadDeferredModules` is a JS function that takes an array of module names
  //   matching wasm files produced by the dart2wasm compiler. It also takes a
  //   callback that should be invoked for each loaded module with 2 arguments:
  //   (1) the module name, (2) the loaded module in a format supported by
  //   `WebAssembly.compile` or `WebAssembly.compileStreaming`. The callback
  //   returns a Promise that resolves to `{module, instance}` (the compiled
  //   `WebAssembly.Module` and instantiated `WebAssembly.Instance`) when the
  //   module is instantiated.
  //   loadDeferredModules should return a Promise that resolves when all the
  //   modules have been loaded and the callback promises have resolved.
  // `loadDeferredId` is a JS function that takes load ID produced by the
  //   compiler when the `use-load-ids` option is passed. Each load ID maps to
  //   one or more wasm files as specified in the emitted JSON file. It also
  //   takes a callback that should be invoked for each loaded module with 2
  //   arguments: (1) the module name, (2) the loaded module in a format
  //   supported by `WebAssembly.compile` or `WebAssembly.compileStreaming`.
  //   The callback returns a Promise that resolves to `{module, instance}`
  //   (the compiled `WebAssembly.Module` and instantiated
  //   `WebAssembly.Instance`) when the module is instantiated.
  //   loadDeferredId should return a Promise that resolves when all the
  //   modules have been loaded and the callback promises have resolved.
  async instantiate(additionalImports, {loadDeferredModules, loadDeferredId} = {}) {
    let dartInstance;

    // Prints to the console
    function printToConsole(value) {
      if (typeof dartPrint == "function") {
        dartPrint(value);
        return;
      }
      if (typeof console == "object" && typeof console.log != "undefined") {
        console.log(value);
        return;
      }
      if (typeof print == "function") {
        print(value);
        return;
      }

      throw "Unable to print message: " + value;
    }

    // A special symbol attached to functions that wrap Dart functions.
    const jsWrappedDartFunctionSymbol = Symbol("JSWrappedDartFunction");

    function finalizeWrapper(dartFunction, wrapped) {
      wrapped.dartFunction = dartFunction;
      wrapped[jsWrappedDartFunctionSymbol] = true;
      return wrapped;
    }

    // Imports
    const dart2wasm = {
            AB: (x0,x1,x2) => new Uint8Array(x0,x1,x2),
      B: s => printToConsole(s),
      BB: (x0,x1,x2) => new DataView(x0,x1,x2),
      C: Function.prototype.call.bind(Number.prototype.toString),
      CB: (o, p) => o[p],
      D: Function.prototype.call.bind(BigInt.prototype.toString),
      DB: (helper, jsTypedArray, jsOffset, wasmArray, wasmArrayOffset, length) => {
        if (length <= 24) {
          helper.fromArray(wasmArray, wasmArrayOffset, length);
          const buffer = helper.buffer;
          for (let i = 0; i < length; i++) {
            jsTypedArray[jsOffset + i] = buffer[i];
          }
          return;
        }
        for (let i = 0; i < length; i += 65536) {
          const n = Math.min(length - i, 65536);
          helper.fromArray(wasmArray, wasmArrayOffset + i, n);
          jsTypedArray.set(helper.buffer.subarray(0, n), jsOffset + i);
        }
      },
      E: (exn) => {
        let stackString = exn.toString();
        let frames = stackString.split('\n');
        let drop = 4;
        if (frames[0].startsWith('Error')) {
            drop += 1;
        }
        return frames.slice(drop).join('\n');
      },
      EB: () => ({
        buffer: new Uint8Array(dartInstance.exports.$copyMemory.buffer),
        toArray: dartInstance.exports.$copyMemoryToWasmI8Array,
        fromArray: dartInstance.exports.$copyWasmI8ArrayToMemory,
      }),
      F: o => String(o),
      FB: o => o.buffer,
      G: () => new Error().stack,
      GB: (helper, jsTypedArray, jsOffset, wasmArray, wasmArrayOffset, length) => {
        if (length <= 24) {
          const buffer = helper.buffer;
          for (let i = 0; i < length; i++) {
            buffer[i] = jsTypedArray[jsOffset + i];
          }
          helper.toArray(wasmArray, wasmArrayOffset, length);
          return;
        }
        for (let i = 0; i < length; i += 65536) {
          const start = jsOffset + i;
          const n = Math.min(length - i, 65536);
          // Avoid allocating a view when copying a whole (small) array.
          const whole = start === 0 && n === jsTypedArray.length;
          helper.buffer.set(
            whole ? jsTypedArray : jsTypedArray.subarray(start, start + n),
          );
          helper.toArray(wasmArray, wasmArrayOffset + i, n);
        }
      },
      H: s => JSON.stringify(s),
      HB: (o, start, length) => new Uint8Array(o.buffer, o.byteOffset + start, length),
      I: Function.prototype.call.bind(Number.prototype.toString),
      IB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Uint8Array) return 1;
        return 2;
      },
      J: Function.prototype.call.bind(String.prototype.indexOf),
      JB: (o, p, v) => o[p] = v,
      K: (s, p, i) => s.lastIndexOf(p, i),
      KB: (o, m, a) => o[m].apply(o, a),
      L: (exn) => {
        if (exn instanceof Error) {
          return exn.stack;
        } else {
          return null;
        }
      },
      LB: x0 => new Array(x0),
      M: o => o === undefined,
      MB: o => [o],
      N: x0 => { globalThis.dartKernels = x0 },
      NB: (o0, o1) => [o0, o1],
      O: (l, r) => l === r,
      OB: (o0, o1, o2) => [o0, o1, o2],
      P: x0 => x0.random(),
      PB: (o0, o1, o2, o3) => [o0, o1, o2, o3],
      Q: o => o,
      QB: (x0,x1,x2) => { x0[x1] = x2 },
      R: o => {
        if (o === undefined || o === null) return 0;
        if (typeof o === 'number') return 1;
        return 2;
      },
      RB: (o, p) => o[p],
      S: () => globalThis.Math,
      SB: () => globalThis,
      T: (wasmFunction,f) => finalizeWrapper(f, function(x0,x1,x2) { return wasmFunction(f,arguments.length,x0,x1,x2) }),
      U: (wasmFunction,f) => finalizeWrapper(f, function(x0,x1,x2) { return wasmFunction(f,arguments.length,x0,x1,x2) }),
      V: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      W: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      X: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      Y: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      Z: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      a: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      b: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      c: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      d: f => f.dartFunction,
      e: o => typeof o === 'function' && o[jsWrappedDartFunctionSymbol] === true,
      f: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      g: (wasmFunction,f) => finalizeWrapper(f, function(x0,x1) { return wasmFunction(f,arguments.length,x0,x1) }),
      h: (p, s, f) => p.then(s, (e) => f(e, e === undefined)),
      i: (c) =>
      queueMicrotask(() => dartInstance.exports.$invokeCallback(c)),
      j: Function.prototype.call.bind(Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength').get),
      k: (o) => new DataView(o.buffer, o.byteOffset, o.byteLength),
      l: Function.prototype.call.bind(DataView.prototype.getFloat64),
      m: Function.prototype.call.bind(DataView.prototype.getFloat32),
      n: Function.prototype.call.bind(DataView.prototype.getUint32),
      o: Function.prototype.call.bind(DataView.prototype.getInt32),
      p: Function.prototype.call.bind(DataView.prototype.getUint16),
      q: Function.prototype.call.bind(DataView.prototype.getInt16),
      r: Function.prototype.call.bind(DataView.prototype.getUint8),
      s: Function.prototype.call.bind(DataView.prototype.getInt8),
      t: (o, i) => o[i],
      u: o => o.length,
      v: o => o,
      w: o => {
        if (o === undefined) return 1;
        var type = typeof o;
        if (type === 'boolean') return 2;
        if (type === 'number') return 3;
        if (type === 'string') return 4;
        if (o instanceof Array) return 5;
        if (ArrayBuffer.isView(o)) {
          if (o instanceof Int8Array) return 6;
          if (o instanceof Uint8Array) return 7;
          if (o instanceof Uint8ClampedArray) return 8;
          if (o instanceof Int16Array) return 9;
          if (o instanceof Uint16Array) return 10;
          if (o instanceof Int32Array) return 11;
          if (o instanceof Uint32Array) return 12;
          if (o instanceof Float32Array) return 13;
          if (o instanceof Float64Array) return 14;
          if (o instanceof DataView) return 15;
        }
        if (o instanceof ArrayBuffer) return 16;
        // Feature check for `SharedArrayBuffer` before doing a type-check.
        if (globalThis.SharedArrayBuffer !== undefined &&
            o instanceof SharedArrayBuffer) {
            return 17;
        }
        if (o instanceof Promise) return 18;
        return 19;
      },
      x: o => o,
      y: b => !!b,
      z: x0 => new ArrayBuffer(x0),

    };

    const baseImports = {
      _: dart2wasm,
      Math: Math,
      Date: Date,
      Object: Object,
      Array: Array,
      Reflect: Reflect,
      WebAssembly: {
        JSTag: WebAssembly.JSTag,
      },
      "": new Proxy({}, { get(_, prop) { return prop; } }),

    };

    

    dartInstance = await WebAssembly.instantiate(this.module, {
      ...baseImports,
      ...additionalImports,
      
    });

    return new InstantiatedApp(this, dartInstance);
  }
}

class InstantiatedApp {
  constructor(compiledApp, instantiatedModule) {
    this.compiledApp = compiledApp;
    this.instantiatedModule = instantiatedModule;
  }

  // Call the main function with the given arguments.
  invokeMain(...args) {
    this.instantiatedModule.exports.$invokeMain(args);
  }
}
