// dom-dependent-form-validation Dart WasmGC kernel — exact mirror of
// form_validate_kernel.c.
//
// Generates the frozen 240-action trace from seed 0x2468ace0, validates the 10
// form fields under 5 dependent rules (email, password, confirmPassword, age,
// agreeTerms), writes [totalErrors, activeErrorCount, totalValidations] into
// `resultsJs`, and returns totalErrors (oracle: 449, active=1, validations=240).

import 'dart:js_interop';
import 'dart:typed_data';

const int _fields = 10;
const int _fieldCap = 32;
const int _actions = 240;
const int _u32 = 0xFFFFFFFF;

final Uint8List _emailSuffix = Uint8List.fromList('@example.com'.codeUnits);

@JSExport()
class FormValidateKernels {
  final Uint8List _fieldBuf = Uint8List(_fields * _fieldCap);
  final Uint8List _val = Uint8List(_fieldCap);
  final Uint8List _digits = Uint8List(8);
  final Uint32List _results = Uint32List(3);

  int _seed = 0;

  double _randNext() {
    _seed = (_seed ^ ((_seed << 13) & _u32)) & _u32;
    _seed = (_seed ^ ((_seed.toSigned(32) >> 17) & _u32)) & _u32;
    _seed = (_seed ^ ((_seed << 5) & _u32)) & _u32;
    return _seed / 4294967296.0;
  }

  bool _emailValid(int base) {
    var len = 0;
    while (_fieldBuf[base + len] != 0) {
      len++;
    }
    if (len == 0) return false;
    var at = -1;
    for (var i = 0; i < len; i++) {
      final c = _fieldBuf[base + i];
      if (c == 0x20 || c == 0x09 || c == 0x0a || c == 0x0d) return false;
      if (c == 0x40 /* '@' */) {
        if (at >= 0) return false;
        at = i;
      }
    }
    if (at <= 0 || at >= len - 1) return false;
    var dot = -1;
    for (var i = at + 1; i < len; i++) {
      final c = _fieldBuf[base + i];
      if (c == 0x40) return false;
      if (c == 0x2e /* '.' */) dot = i;
    }
    if (dot < 0) return false;
    if (dot == at + 1 || dot == len - 1) return false;
    return true;
  }

  int _parseAge(int base) {
    var i = 0;
    while (_fieldBuf[base + i] == 0x20 || _fieldBuf[base + i] == 0x09) {
      i++;
    }
    var neg = false;
    if (_fieldBuf[base + i] == 0x2d /* '-' */) {
      neg = true;
      i++;
    }
    var n = 0;
    var any = false;
    while (_fieldBuf[base + i] >= 0x30 && _fieldBuf[base + i] <= 0x39) {
      n = n * 10 + (_fieldBuf[base + i] - 0x30);
      any = true;
      i++;
    }
    if (!any) return -1;
    return neg ? -n : n;
  }

  int _strLen(int base) {
    var i = 0;
    while (_fieldBuf[base + i] != 0) {
      i++;
    }
    return i;
  }

  bool _strEqual(int aBase, int bBase) {
    var i = 0;
    for (;;) {
      final a = _fieldBuf[aBase + i];
      final b = _fieldBuf[bBase + i];
      if (a != b) return false;
      if (a == 0) return true;
      i++;
    }
  }

  int _validate() {
    var errs = 0;
    const emailOff = 0 * _fieldCap;
    const passwordOff = 1 * _fieldCap;
    const confirmOff = 2 * _fieldCap;
    const ageOff = 3 * _fieldCap;
    const termsOff = 7 * _fieldCap;

    if (_fieldBuf[emailOff] != 0 && !_emailValid(emailOff)) {
      errs++;
    }
    if (_fieldBuf[passwordOff] != 0 && _strLen(passwordOff) < 8) {
      errs++;
    }
    if (_fieldBuf[confirmOff] != 0 && !_strEqual(confirmOff, passwordOff)) {
      errs++;
    }
    if (_fieldBuf[ageOff] != 0) {
      final a = _parseAge(ageOff);
      if (a < 0 || a < 18) {
        errs++;
      }
    }
    if (_fieldBuf[termsOff] != 0 &&
        !(_fieldBuf[termsOff] == 0x74 && // 't'
            _fieldBuf[termsOff + 1] == 0x72 && // 'r'
            _fieldBuf[termsOff + 2] == 0x75 && // 'u'
            _fieldBuf[termsOff + 3] == 0x65 && // 'e'
            _fieldBuf[termsOff + 4] == 0)) {
      errs++;
    }
    return errs;
  }

  @JSExport('stage_form_validate_trace')
  void stageFormValidateTrace(JSUint32Array resultsJs) {}

  @JSExport('form_validate_trace_staged')
  int formValidateTraceStaged() {
    _fieldBuf.fillRange(0, _fields * _fieldCap, 0);

    _seed = 0x2468ace0;
    var totalErrors = 0;
    var totalValidations = 0;

    for (var a = 0; a < _actions; a++) {
      final field = (_randNext() * 10.0).toInt();
      final valLenAlpha = 3 + (_randNext() * 15.0).toInt();
      var vlen = 0;
      for (var j = 0; j < valLenAlpha; j++) {
        final c = (_randNext() * 26.0).toInt();
        if (vlen < _fieldCap - 1) {
          _val[vlen++] = 0x61 + c; // 'a' + c
        }
      }
      if (field == 0) {
        for (var j = 0; j < 12; j++) {
          if (vlen < _fieldCap - 1) {
            _val[vlen++] = _emailSuffix[j];
          }
        }
      } else if (field == 3) {
        final age = 15 + (_randNext() * 50.0).toInt();
        vlen = 0;
        var nb = 0;
        var x = age;
        do {
          _digits[nb++] = 0x30 + (x % 10);
          x ~/= 10;
        } while (x != 0);
        for (var j = nb - 1; j >= 0; j--) {
          _val[vlen++] = _digits[j];
        }
      } else if (field == 7) {
        final truthy = _randNext() > 0.5;
        vlen = 0;
        if (truthy) {
          _val[vlen++] = 0x74; // 't'
          _val[vlen++] = 0x72; // 'r'
          _val[vlen++] = 0x75; // 'u'
          _val[vlen++] = 0x65; // 'e'
        } else {
          _val[vlen++] = 0x66; // 'f'
          _val[vlen++] = 0x61; // 'a'
          _val[vlen++] = 0x6c; // 'l'
          _val[vlen++] = 0x73; // 's'
          _val[vlen++] = 0x65; // 'e'
        }
      }
      _randNext(); // consume action type
      _val[vlen] = 0;

      final dstOff = field * _fieldCap;
      var cp = 0;
      while (cp < vlen && cp < _fieldCap - 1) {
        _fieldBuf[dstOff + cp] = _val[cp];
        cp++;
      }
      _fieldBuf[dstOff + cp] = 0;
      totalValidations++;

      totalErrors += _validate();
    }

    final active = _validate();
    _results[0] = totalErrors;
    _results[1] = active;
    _results[2] = totalValidations;
    return totalErrors;
  }

  @JSExport('form_validate_trace_out')
  int formValidateTraceOut(int i) => _results[i];

  @JSExport('form_validate_trace')
  int formValidateTrace(JSUint32Array resultsJs) {
    stageFormValidateTrace(resultsJs);
    final totalErrors = formValidateTraceStaged();
    resultsJs.toDart.setRange(0, 3, _results);
    return totalErrors;
  }
}

void main() {
  dartKernels = createJSInteropWrapper(FormValidateKernels());
}

@JS('dartKernels')
external set dartKernels(JSObject value);
