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
  //   returns a Promise that resolves when the module is instantiated.
  //   loadDeferredModules should return a Promise that resolves when all the
  //   modules have been loaded and the callback promises have resolved.
  // `loadDeferredId` is a JS function that takes load ID produced by the
  //   compiler when the `use-load-ids` option is passed. Each load ID maps to
  //   one or more wasm files as specified in the emitted JSON file. It also
  //   takes a callback that should be invoked for each loaded module with 2
  //   arguments: (1) the module name, (2) the loaded module in a format
  //   supported by `WebAssembly.compile` or `WebAssembly.compileStreaming`.
  //   The callback returns a Promise that resolves when the module is
  //   instantiated.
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
            AB: b => !!b,
      AC: () => globalThis,
      B: s => printToConsole(s),
      BB: x0 => new Int8Array(x0),
      C: Function.prototype.call.bind(Number.prototype.toString),
      CB: x0 => new Uint8Array(x0),
      D: Function.prototype.call.bind(BigInt.prototype.toString),
      DB: x0 => new Uint8ClampedArray(x0),
      E: (exn) => {
        let stackString = exn.toString();
        let frames = stackString.split('\n');
        let drop = 4;
        if (frames[0].startsWith('Error')) {
            drop += 1;
        }
        return frames.slice(drop).join('\n');
      },
      EB: x0 => new Int16Array(x0),
      F: () => new Error().stack,
      FB: x0 => new Uint16Array(x0),
      G: s => JSON.stringify(s),
      GB: x0 => new Int32Array(x0),
      H: Function.prototype.call.bind(Number.prototype.toString),
      HB: x0 => new Uint32Array(x0),
      I: Function.prototype.call.bind(String.prototype.indexOf),
      IB: x0 => new Float32Array(x0),
      J: (s, p, i) => s.lastIndexOf(p, i),
      JB: x0 => new Float64Array(x0),
      K: (exn) => {
        if (exn instanceof Error) {
          return exn.stack;
        } else {
          return null;
        }
      },
      KB: x0 => new ArrayBuffer(x0),
      L: o => o === undefined,
      LB: (x0,x1,x2) => new Uint8Array(x0,x1,x2),
      M: o => String(o),
      MB: (x0,x1,x2) => new DataView(x0,x1,x2),
      N: x0 => { globalThis.dartKernels = x0 },
      NB: (o, p) => o[p],
      O: (l, r) => l === r,
      OB: (b, o) => new DataView(b, o),
      P: x0 => x0.random(),
      PB: (b, o, l) => new DataView(b, o, l),
      Q: o => o,
      QB: o => o.byteOffset,
      R: o => {
        if (o === undefined || o === null) return 0;
        if (typeof o === 'number') return 1;
        return 2;
      },
      RB: o => o.buffer,
      S: () => globalThis.Math,
      SB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Float64Array) return 1;
        return 2;
      },
      T: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      TB: Function.prototype.call.bind(DataView.prototype.setFloat64),
      U: (wasmFunction,f) => finalizeWrapper(f, function(x0,x1) { return wasmFunction(f,arguments.length,x0,x1) }),
      UB: Function.prototype.call.bind(DataView.prototype.setFloat32),
      V: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      VB: (t, s) => t.set(s),
      W: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      WB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Float32Array) return 1;
        return 2;
      },
      X: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      XB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Uint32Array) return 1;
        return 2;
      },
      Y: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      YB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Int32Array) return 1;
        return 2;
      },
      Z: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      ZB: o => o instanceof Uint16Array,
      a: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      aB: o => o instanceof Int16Array,
      b: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      bB: o => o instanceof Uint8ClampedArray,
      c: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      cB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Uint8Array) return 1;
        return 2;
      },
      d: o => o,
      dB: Function.prototype.call.bind(DataView.prototype.setInt32),
      e: o => typeof o === 'function' && o[jsWrappedDartFunctionSymbol] === true,
      eB: Function.prototype.call.bind(DataView.prototype.setUint32),
      f: f => f.dartFunction,
      fB: Function.prototype.call.bind(DataView.prototype.setInt16),
      g: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      gB: Function.prototype.call.bind(DataView.prototype.setUint16),
      h: (wasmFunction,f) => finalizeWrapper(f, function(x0,x1) { return wasmFunction(f,arguments.length,x0,x1) }),
      hB: Function.prototype.call.bind(DataView.prototype.setUint8),
      i: (p, s, f) => p.then(s, (e) => f(e, e === undefined)),
      iB: Function.prototype.call.bind(DataView.prototype.setInt8),
      j: (c) =>
      queueMicrotask(() => dartInstance.exports.$invokeCallback(c)),
      jB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Int8Array) return 1;
        return 2;
      },
      k: Function.prototype.call.bind(Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength').get),
      kB: (o, start, length) => new Float64Array(o.buffer, o.byteOffset + start, length),
      l: (o) => new DataView(o.buffer, o.byteOffset, o.byteLength),
      lB: (o, start, length) => new Float32Array(o.buffer, o.byteOffset + start, length),
      m: Function.prototype.call.bind(DataView.prototype.getFloat64),
      mB: (o, start, length) => new Uint32Array(o.buffer, o.byteOffset + start, length),
      n: Function.prototype.call.bind(DataView.prototype.getFloat32),
      nB: (o, start, length) => new Int32Array(o.buffer, o.byteOffset + start, length),
      o: Function.prototype.call.bind(DataView.prototype.getUint32),
      oB: (o, start, length) => new Uint16Array(o.buffer, o.byteOffset + start, length),
      p: Function.prototype.call.bind(DataView.prototype.getInt32),
      pB: (o, start, length) => new Int16Array(o.buffer, o.byteOffset + start, length),
      q: Function.prototype.call.bind(DataView.prototype.getUint16),
      qB: (o, start, length) => new Uint8ClampedArray(o.buffer, o.byteOffset + start, length),
      r: Function.prototype.call.bind(DataView.prototype.getInt16),
      rB: (o, start, length) => new Uint8Array(o.buffer, o.byteOffset + start, length),
      s: Function.prototype.call.bind(DataView.prototype.getUint8),
      sB: (o, start, length) => new Int8Array(o.buffer, o.byteOffset + start, length),
      t: Function.prototype.call.bind(DataView.prototype.getInt8),
      tB: (o, p, v) => o[p] = v,
      u: (o, i) => o[i],
      uB: (o, m, a) => o[m].apply(o, a),
      v: o => o.length,
      vB: o => [o],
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
      wB: (o0, o1) => [o0, o1],
      x: o => o,
      xB: (o0, o1, o2) => [o0, o1, o2],
      y: x0 => new Array(x0),
      yB: (o0, o1, o2, o3) => [o0, o1, o2, o3],
      z: (x0,x1,x2) => { x0[x1] = x2 },
      zB: (o, p) => o[p],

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
