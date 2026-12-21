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
            B: s => printToConsole(s),
      C: Function.prototype.call.bind(Number.prototype.toString),
      D: Function.prototype.call.bind(String.prototype.indexOf),
      E: (exn) => {
        let stackString = exn.toString();
        let frames = stackString.split('\n');
        let drop = 4;
        if (frames[0].startsWith('Error')) {
            drop += 1;
        }
        return frames.slice(drop).join('\n');
      },
      F: o => String(o),
      G: () => new Error().stack,
      H: s => JSON.stringify(s),
      I: (s, p, i) => s.lastIndexOf(p, i),
      J: Function.prototype.call.bind(Number.prototype.toString),
      K: Function.prototype.call.bind(BigInt.prototype.toString),
      L: (exn) => {
        if (exn instanceof Error) {
          return exn.stack;
        } else {
          return null;
        }
      },
      M: o => o === undefined,
      N: x0 => { globalThis.dartKernels = x0 },
      O: (l, r) => l === r,
      P: x0 => x0.random(),
      Q: o => o,
      R: o => {
        if (o === undefined || o === null) return 0;
        if (typeof o === 'number') return 1;
        return 2;
      },
      S: () => globalThis.Math,
      T: (wasmFunction,f) => finalizeWrapper(f, function(x0,x1) { return wasmFunction(f,arguments.length,x0,x1) }),
      U: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      V: (wasmFunction,f) => finalizeWrapper(f, function(x0,x1) { return wasmFunction(f,arguments.length,x0,x1) }),
      W: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      X: Function.prototype.call.bind(DataView.prototype.setUint32),
      Y: (o) => new DataView(o.buffer, o.byteOffset, o.byteLength),
      Z: Function.prototype.call.bind(Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength').get),
      a: Function.prototype.call.bind(DataView.prototype.getUint8),
      b: Function.prototype.call.bind(DataView.prototype.getUint32),
      c: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Uint32Array) return 1;
        return 2;
      },
      d: o => o.buffer,
      e: (helper, jsTypedArray, jsOffset, wasmArray, wasmArrayOffset, length) => {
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
      f: () => ({
        buffer: new Uint8Array(dartInstance.exports.$copyMemory.buffer),
        toArray: dartInstance.exports.$copyMemoryToWasmI8Array,
        fromArray: dartInstance.exports.$copyWasmI8ArrayToMemory,
      }),
      g: (o, start, length) => new Uint8Array(o.buffer, o.byteOffset + start, length),
      h: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Uint8Array) return 1;
        return 2;
      },
      i: (o, p, v) => o[p] = v,
      j: (o, m, a) => o[m].apply(o, a),
      k: x0 => new Array(x0),
      l: o => [o],
      m: (o0, o1) => [o0, o1],
      n: (o0, o1, o2) => [o0, o1, o2],
      o: (o0, o1, o2, o3) => [o0, o1, o2, o3],
      p: (x0,x1,x2) => { x0[x1] = x2 },
      q: o => o,
      r: (o, p) => o[p],
      s: () => globalThis,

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
