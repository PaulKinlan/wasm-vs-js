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
            AB: (t, s) => t.set(s),
      B: s => printToConsole(s),
      BB: Function.prototype.call.bind(DataView.prototype.setFloat32),
      C: Function.prototype.call.bind(Number.prototype.toString),
      CB: Function.prototype.call.bind(DataView.prototype.getFloat32),
      D: Function.prototype.call.bind(BigInt.prototype.toString),
      DB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Float32Array) return 1;
        return 2;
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
      EB: Function.prototype.call.bind(DataView.prototype.getUint32),
      F: o => String(o),
      FB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Uint32Array) return 1;
        return 2;
      },
      G: () => new Error().stack,
      GB: Function.prototype.call.bind(DataView.prototype.getInt32),
      H: s => JSON.stringify(s),
      HB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Int32Array) return 1;
        return 2;
      },
      I: Function.prototype.call.bind(Number.prototype.toString),
      IB: Function.prototype.call.bind(DataView.prototype.getUint16),
      J: Function.prototype.call.bind(String.prototype.indexOf),
      JB: o => o instanceof Uint16Array,
      K: (s, p, i) => s.lastIndexOf(p, i),
      KB: Function.prototype.call.bind(DataView.prototype.getInt16),
      L: (exn) => {
        if (exn instanceof Error) {
          return exn.stack;
        } else {
          return null;
        }
      },
      LB: o => o instanceof Int16Array,
      M: o => o === undefined,
      MB: o => o instanceof Uint8ClampedArray,
      N: x0 => { globalThis.dartKernels = x0 },
      NB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Uint8Array) return 1;
        return 2;
      },
      O: (l, r) => l === r,
      OB: Function.prototype.call.bind(DataView.prototype.setInt32),
      P: x0 => x0.random(),
      PB: Function.prototype.call.bind(DataView.prototype.setUint32),
      Q: o => o,
      QB: Function.prototype.call.bind(DataView.prototype.setInt16),
      R: o => {
        if (o === undefined || o === null) return 0;
        if (typeof o === 'number') return 1;
        return 2;
      },
      RB: Function.prototype.call.bind(DataView.prototype.setUint16),
      S: () => globalThis.Math,
      SB: Function.prototype.call.bind(DataView.prototype.setUint8),
      T: (wasmFunction,f) => finalizeWrapper(f, function(x0,x1,x2) { return wasmFunction(f,arguments.length,x0,x1,x2) }),
      TB: Function.prototype.call.bind(DataView.prototype.setInt8),
      U: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      UB: Function.prototype.call.bind(DataView.prototype.getInt8),
      V: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      VB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Int8Array) return 1;
        return 2;
      },
      W: (wasmFunction,f) => finalizeWrapper(f, function(x0,x1,x2) { return wasmFunction(f,arguments.length,x0,x1,x2) }),
      WB: (o, start, length) => new Float64Array(o.buffer, o.byteOffset + start, length),
      X: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      XB: (o, start, length) => new Float32Array(o.buffer, o.byteOffset + start, length),
      Y: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      YB: (o, start, length) => new Uint32Array(o.buffer, o.byteOffset + start, length),
      Z: b => !!b,
      ZB: (o, start, length) => new Int32Array(o.buffer, o.byteOffset + start, length),
      a: x0 => new Array(x0),
      aB: (o, start, length) => new Uint16Array(o.buffer, o.byteOffset + start, length),
      b: (x0,x1,x2) => { x0[x1] = x2 },
      bB: (o, start, length) => new Int16Array(o.buffer, o.byteOffset + start, length),
      c: x0 => new Int8Array(x0),
      cB: (o, start, length) => new Uint8ClampedArray(o.buffer, o.byteOffset + start, length),
      d: x0 => new Uint8Array(x0),
      dB: (o, start, length) => new Uint8Array(o.buffer, o.byteOffset + start, length),
      e: x0 => new Uint8ClampedArray(x0),
      eB: (o, start, length) => new Int8Array(o.buffer, o.byteOffset + start, length),
      f: x0 => new Int16Array(x0),
      fB: o => o,
      g: x0 => new Uint16Array(x0),
      gB: f => f.dartFunction,
      h: x0 => new Int32Array(x0),
      hB: o => typeof o === 'function' && o[jsWrappedDartFunctionSymbol] === true,
      i: x0 => new Uint32Array(x0),
      iB: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      j: (jsArray, jsArrayOffset, wasmArray, wasmArrayOffset, length) => {
        const getValue = dartInstance.exports.$wasmI32ArrayGet;
        for (let i = 0; i < length; i++) {
          jsArray[jsArrayOffset + i] = getValue(wasmArray, wasmArrayOffset + i);
        }
      },
      jB: (wasmFunction,f) => finalizeWrapper(f, function(x0,x1) { return wasmFunction(f,arguments.length,x0,x1) }),
      k: x0 => new Float32Array(x0),
      kB: (p, s, f) => p.then(s, (e) => f(e, e === undefined)),
      l: x0 => new Float64Array(x0),
      lB: (c) =>
      queueMicrotask(() => dartInstance.exports.$invokeCallback(c)),
      m: x0 => new ArrayBuffer(x0),
      mB: (o, i) => o[i],
      n: (x0,x1,x2) => new Uint8Array(x0,x1,x2),
      nB: o => o.length,
      o: (x0,x1,x2) => new DataView(x0,x1,x2),
      oB: o => o,
      p: (o, p) => o[p],
      pB: o => {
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
      q: (o) => new DataView(o.buffer, o.byteOffset, o.byteLength),
      qB: (jsArray, jsArrayOffset, wasmArray, wasmArrayOffset, length) => {
        const setValue = dartInstance.exports.$wasmI32ArraySet;
        for (let i = 0; i < length; i++) {
          setValue(wasmArray, wasmArrayOffset + i, jsArray[jsArrayOffset + i]);
        }
      },
      r: Function.prototype.call.bind(Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength').get),
      rB: (o, p, v) => o[p] = v,
      s: o => o.buffer,
      sB: (o, m, a) => o[m].apply(o, a),
      t: Function.prototype.call.bind(DataView.prototype.getUint8),
      tB: o => [o],
      u: (b, o) => new DataView(b, o),
      uB: (o0, o1) => [o0, o1],
      v: (b, o, l) => new DataView(b, o, l),
      vB: (o0, o1, o2) => [o0, o1, o2],
      w: o => o.byteOffset,
      wB: (o0, o1, o2, o3) => [o0, o1, o2, o3],
      x: Function.prototype.call.bind(DataView.prototype.getFloat64),
      xB: (o, p) => o[p],
      y: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Float64Array) return 1;
        return 2;
      },
      yB: () => globalThis,
      z: Function.prototype.call.bind(DataView.prototype.setFloat64),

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
