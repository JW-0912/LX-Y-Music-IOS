#!/usr/bin/env python3
"""Xcode 26 type-checks AetherEngine's PerFrameBenchmark.keyFramePacket
(nested map + flatMap with inferred UInt8 arithmetic) until it times out:
"the compiler is unable to type-check this expression in reasonable time".
Rewrite that one expression as explicit typed loops. Semantics unchanged.
Run against the SPM checkout before xcodebuild. Idempotent; fails loudly
if the upstream snippet changed so we notice instead of silently no-op."""
import sys

OLD = """        let nals: [[UInt8]] = [[35 << 1, 1, 0x50], sei]
            + (0 ..< 4).map { i in [19 << 1, 1] + (0 ..< sliceBytes / 4).map { UInt8(0x11 &+ UInt8(truncatingIfNeeded: $0 &* 7 &+ i)) | 1 } }
        return nals.flatMap { nal in
            [UInt8(nal.count >> 24 & 0xFF), UInt8(nal.count >> 16 & 0xFF), UInt8(nal.count >> 8 & 0xFF),
             UInt8(nal.count & 0xFF)] + nal
        }"""

NEW = """        var nals: [[UInt8]] = [[35 << 1, 1, 0x50], sei]
        for i in 0 ..< 4 {
            var slice: [UInt8] = [19 << 1, 1]
            slice.reserveCapacity(2 + sliceBytes / 4)
            for j in 0 ..< sliceBytes / 4 {
                let byte: UInt8 = 0x11 &+ UInt8(truncatingIfNeeded: j &* 7 &+ i)
                slice.append(byte | 1)
            }
            nals.append(slice)
        }
        var packet: [UInt8] = []
        for nal in nals {
            let count: Int = nal.count
            packet.append(UInt8(count >> 24 & 0xFF))
            packet.append(UInt8(count >> 16 & 0xFF))
            packet.append(UInt8(count >> 8 & 0xFF))
            packet.append(UInt8(count & 0xFF))
            packet.append(contentsOf: nal)
        }
        return packet"""


OLD2 = """        func median(_ key: KeyPath<FrameUpscaler.StageTimes, Double>) -> Double {
            let sorted = steps.map { $0[keyPath: key] }.sorted()
            return sorted.isEmpty ? 0 : sorted[sorted.count / 2] * 1000
        }
        var note = Self.describe(stage.plan)
        if stage.plan.mlScale != nil {
            note += String(format: "; ML median %.0f us; edge median %.0f us", median(\\.ml), median(\\.edge))
        }
        note += String(format: "; GPU median %.0f us", median(\\.metalGPU))"""

NEW2 = """        var mlValues: [Double] = []
        var edgeValues: [Double] = []
        var gpuValues: [Double] = []
        for step in steps {
            mlValues.append(step.ml)
            edgeValues.append(step.edge)
            gpuValues.append(step.metalGPU)
        }
        mlValues.sort()
        edgeValues.sort()
        gpuValues.sort()
        let mlMedian: Double = mlValues.isEmpty ? 0 : mlValues[mlValues.count / 2] * 1000
        let edgeMedian: Double = edgeValues.isEmpty ? 0 : edgeValues[edgeValues.count / 2] * 1000
        let gpuMedian: Double = gpuValues.isEmpty ? 0 : gpuValues[gpuValues.count / 2] * 1000
        var note = Self.describe(stage.plan)
        if stage.plan.mlScale != nil {
            note += String(format: "; ML median %.0f us; edge median %.0f us", mlMedian, edgeMedian)
        }
        note += String(format: "; GPU median %.0f us", gpuMedian)"""

PATCHES = [(OLD, NEW), (OLD2, NEW2)]


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: patch-aetherengine-xcode26.py <PerFrameBenchmark.swift>", file=sys.stderr)
        return 2
    path = sys.argv[1]
    with open(path, encoding="utf-8") as fh:
        src = fh.read()
    for old, new in PATCHES:
        if new in src:
            continue
        if old not in src:
            print(f"ERROR: upstream snippet not found in {path}; AE changed, re-check patch", file=sys.stderr)
            return 1
        src = src.replace(old, new, 1)
    import os,stat; os.chmod(path, os.stat(path).st_mode|stat.S_IWRITE)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(src)
    print(f"patched: {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
