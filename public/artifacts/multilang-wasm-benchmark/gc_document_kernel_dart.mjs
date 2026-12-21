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
            AB: x0 => new Int16Array(x0),
      AC: (o, start, length) => new Uint8Array(o.buffer, o.byteOffset + start, length),
      B: s => printToConsole(s),
      BB: x0 => new Uint16Array(x0),
      BC: (o, start, length) => new Int8Array(o.buffer, o.byteOffset + start, length),
      C: Function.prototype.call.bind(Number.prototype.toString),
      CB: x0 => new Int32Array(x0),
      CC: o => o,
      D: Function.prototype.call.bind(String.prototype.indexOf),
      DB: x0 => new Uint32Array(x0),
      DC: b => !!b,
      E: (exn) => {
        let stackString = exn.toString();
        let frames = stackString.split('\n');
        let drop = 4;
        if (frames[0].startsWith('Error')) {
            drop += 1;
        }
        return frames.slice(drop).join('\n');
      },
      EB: (jsArray, jsArrayOffset, wasmArray, wasmArrayOffset, length) => {
        const getValue = dartInstance.exports.$wasmI32ArrayGet;
        for (let i = 0; i < length; i++) {
          jsArray[jsArrayOffset + i] = getValue(wasmArray, wasmArrayOffset + i);
        }
      },
      EC: f => f.dartFunction,
      F: o => String(o),
      FB: x0 => new Float32Array(x0),
      FC: o => typeof o === 'function' && o[jsWrappedDartFunctionSymbol] === true,
      G: () => new Error().stack,
      GB: x0 => new Float64Array(x0),
      GC: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      H: s => JSON.stringify(s),
      HB: x0 => new ArrayBuffer(x0),
      HC: (wasmFunction,f) => finalizeWrapper(f, function(x0,x1) { return wasmFunction(f,arguments.length,x0,x1) }),
      I: (s, p, i) => s.lastIndexOf(p, i),
      IB: (x0,x1,x2) => new Uint8Array(x0,x1,x2),
      IC: (p, s, f) => p.then(s, (e) => f(e, e === undefined)),
      J: Function.prototype.call.bind(Number.prototype.toString),
      JB: (x0,x1,x2) => new DataView(x0,x1,x2),
      JC: (c) =>
      queueMicrotask(() => dartInstance.exports.$invokeCallback(c)),
      K: Function.prototype.call.bind(BigInt.prototype.toString),
      KB: (o, p) => o[p],
      KC: (o, i) => o[i],
      L: (exn) => {
        if (exn instanceof Error) {
          return exn.stack;
        } else {
          return null;
        }
      },
      LB: (o) => new DataView(o.buffer, o.byteOffset, o.byteLength),
      LC: o => o.length,
      M: o => o === undefined,
      MB: Function.prototype.call.bind(Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength').get),
      MC: o => o,
      N: x0 => { globalThis.dartKernels = x0 },
      NB: o => o.buffer,
      NC: o => {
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
      O: (l, r) => l === r,
      OB: Function.prototype.call.bind(DataView.prototype.getUint8),
      OC: (helper, jsTypedArray, jsOffset, wasmArray, wasmArrayOffset, length) => {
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
      P: x0 => x0.random(),
      PB: (b, o) => new DataView(b, o),
      PC: (o, p, v) => o[p] = v,
      Q: o => o,
      QB: (b, o, l) => new DataView(b, o, l),
      QC: (o, m, a) => o[m].apply(o, a),
      R: o => {
        if (o === undefined || o === null) return 0;
        if (typeof o === 'number') return 1;
        return 2;
      },
      RB: o => o.byteOffset,
      RC: o => [o],
      S: () => globalThis.Math,
      SB: Function.prototype.call.bind(DataView.prototype.getFloat64),
      SC: (o0, o1) => [o0, o1],
      T: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      TB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Float64Array) return 1;
        return 2;
      },
      TC: (o0, o1, o2) => [o0, o1, o2],
      U: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      UB: Function.prototype.call.bind(DataView.prototype.setFloat64),
      UC: (o0, o1, o2, o3) => [o0, o1, o2, o3],
      V: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      VB: (t, s) => t.set(s),
      VC: (o, p) => o[p],
      W: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      WB: Function.prototype.call.bind(DataView.prototype.setFloat32),
      WC: () => globalThis,
      X: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      XB: Function.prototype.call.bind(DataView.prototype.getFloat32),
      Y: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      YB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Float32Array) return 1;
        return 2;
      },
      Z: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      ZB: Function.prototype.call.bind(DataView.prototype.getUint32),
      a: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      aB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Uint32Array) return 1;
        return 2;
      },
      b: (wasmFunction,f) => finalizeWrapper(f, function(x0,x1,x2) { return wasmFunction(f,arguments.length,x0,x1,x2) }),
      bB: Function.prototype.call.bind(DataView.prototype.getInt32),
      c: (wasmFunction,f) => finalizeWrapper(f, function(x0,x1,x2) { return wasmFunction(f,arguments.length,x0,x1,x2) }),
      cB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Int32Array) return 1;
        return 2;
      },
      d: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      dB: Function.prototype.call.bind(DataView.prototype.getUint16),
      e: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      eB: o => o instanceof Uint16Array,
      f: (wasmFunction,f) => finalizeWrapper(f, function(x0,x1,x2) { return wasmFunction(f,arguments.length,x0,x1,x2) }),
      fB: Function.prototype.call.bind(DataView.prototype.getInt16),
      g: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      gB: o => o instanceof Int16Array,
      h: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      hB: o => o instanceof Uint8ClampedArray,
      i: (wasmFunction,f) => finalizeWrapper(f, function(x0,x1,x2) { return wasmFunction(f,arguments.length,x0,x1,x2) }),
      iB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Uint8Array) return 1;
        return 2;
      },
      j: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      jB: (helper, jsTypedArray, jsOffset, wasmArray, wasmArrayOffset, length) => {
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
      k: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      kB: () => ({
        buffer: new Uint8Array(dartInstance.exports.$copyMemory.buffer),
        toArray: dartInstance.exports.$copyMemoryToWasmI8Array,
        fromArray: dartInstance.exports.$copyWasmI8ArrayToMemory,
      }),
      l: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      lB: Function.prototype.call.bind(DataView.prototype.setInt32),
      m: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      mB: Function.prototype.call.bind(DataView.prototype.setUint32),
      n: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      nB: Function.prototype.call.bind(DataView.prototype.setInt16),
      o: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      oB: Function.prototype.call.bind(DataView.prototype.setUint16),
      p: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      pB: Function.prototype.call.bind(DataView.prototype.setUint8),
      q: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      qB: Function.prototype.call.bind(DataView.prototype.setInt8),
      r: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      rB: Function.prototype.call.bind(DataView.prototype.getInt8),
      s: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      sB: o => {
        if (o === null || o === undefined) return 0;
        if (o instanceof Int8Array) return 1;
        return 2;
      },
      t: (wasmFunction,f) => finalizeWrapper(f, function(x0) { return wasmFunction(f,arguments.length,x0) }),
      tB: (o, start, length) => new Float64Array(o.buffer, o.byteOffset + start, length),
      u: (wasmFunction,f) => finalizeWrapper(f, function() { return wasmFunction(f,arguments.length) }),
      uB: (o, start, length) => new Float32Array(o.buffer, o.byteOffset + start, length),
      v: x0 => new Array(x0),
      vB: (o, start, length) => new Uint32Array(o.buffer, o.byteOffset + start, length),
      w: (x0,x1,x2) => { x0[x1] = x2 },
      wB: (o, start, length) => new Int32Array(o.buffer, o.byteOffset + start, length),
      x: x0 => new Int8Array(x0),
      xB: (o, start, length) => new Uint16Array(o.buffer, o.byteOffset + start, length),
      y: x0 => new Uint8Array(x0),
      yB: (o, start, length) => new Int16Array(o.buffer, o.byteOffset + start, length),
      z: x0 => new Uint8ClampedArray(x0),
      zB: (o, start, length) => new Uint8ClampedArray(o.buffer, o.byteOffset + start, length),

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
