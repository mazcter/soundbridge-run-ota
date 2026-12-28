/* Fast in-place radix-2 Cooley-Tukey FFT/IFFT with precomputed tables.
 * Zero external dependencies; designed for real-time on-device Griffin-Lim.
 */
(function (global) {
  "use strict";

  class Radix2FFT {
    constructor(size) {
      if ((size & (size - 1)) !== 0 || size < 2) {
        throw new Error(`FFT size must be a power of 2, got ${size}`);
      }
      this.size = size;
      this.half = size >>> 1;
      const bits = Math.log2(size) | 0;

      this.bitRev = new Uint32Array(size);
      for (let i = 0; i < size; i++) {
        let x = i;
        let r = 0;
        for (let b = 0; b < bits; b++) {
          r = (r << 1) | (x & 1);
          x >>>= 1;
        }
        this.bitRev[i] = r;
      }

      this.cosTable = new Float32Array(this.half);
      this.sinTable = new Float32Array(this.half);
      const twoPiOverN = (2 * Math.PI) / size;
      for (let k = 0; k < this.half; k++) {
        const angle = twoPiOverN * k;
        this.cosTable[k] = Math.cos(angle);
        this.sinTable[k] = Math.sin(angle);
      }
    }

    _transform(re, im, inverse) {
      const n = this.size;
      const bitRev = this.bitRev;
      const cosTable = this.cosTable;
      const sinTable = this.sinTable;

      for (let i = 0; i < n; i++) {
        const j = bitRev[i];
        if (j > i) {
          let tmp = re[i];
          re[i] = re[j];
          re[j] = tmp;
          tmp = im[i];
          im[i] = im[j];
          im[j] = tmp;
        }
      }

      const sinSign = inverse ? 1 : -1;
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >>> 1;
        const step = n / size;
        for (let i = 0; i < n; i += size) {
          for (let j = 0; j < half; j++) {
            const k = j * step;
            const wr = cosTable[k];
            const wi = sinSign * sinTable[k];
            const idxA = i + j;
            const idxB = idxA + half;
            const tr = wr * re[idxB] - wi * im[idxB];
            const ti = wr * im[idxB] + wi * re[idxB];
            re[idxB] = re[idxA] - tr;
            im[idxB] = im[idxA] - ti;
            re[idxA] += tr;
            im[idxA] += ti;
          }
        }
      }

      if (inverse) {
        const invN = 1.0 / n;
        for (let i = 0; i < n; i++) {
          re[i] *= invN;
          im[i] *= invN;
        }
      }
    }

    forward(re, im) {
      this._transform(re, im, false);
    }

    inverse(re, im) {
      this._transform(re, im, true);
    }
  }

  global.Radix2FFT = Radix2FFT;
})(typeof window !== "undefined" ? window : globalThis);
