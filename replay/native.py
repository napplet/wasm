"""Replay trusted Acid test turns with the toolkit's native Wasmtime fixture."""

import hashlib
import json
import os
from pathlib import Path
import sys

import cbor2

HERE = Path(__file__).resolve().parent
WORKSPACE = HERE.parent.parent
sys.path.insert(0, str(WORKSPACE / "wasm/test/interop"))
import wasmtime_host as native

FIXTURE = WORKSPACE / "wubl/devices/acid-wasm"
LOCAL_PIN = "33dab57494fc60bb748a27154159145cf1e43afba36f78e8678e72ae1a84bf45"


def compare(group):
    path = str(FIXTURE)
    native.CASES[path] = group["turns"]
    results = native.run(path)["turns"]
    assert len(results) == 1203
    assert results[1]["messages"][0]["payload"]["type"] == "hello"
    assert results[2]["messages"][0]["payload"]["type"] == "ready"
    digest = hashlib.sha256()
    samples = 0
    for i, result in enumerate(results[3:]):
        assert len(result["messages"]) == 1
        msg = result["messages"][0]
        assert msg["type"] == "inc.channel.emit" and msg["channelId"] == "c0"
        payload = msg["payload"]
        sent = group["turns"][i + 3][1]["payload"]
        assert payload["t0"] == sent["t0"] and payload["frames"] == sent["frames"]
        tagged = payload["pcm"]
        assert isinstance(tagged, cbor2.CBORTag) and tagged.tag == 85
        block = tagged.value
        assert len(block) == sent["frames"] * 8
        assert hashlib.sha256(block).hexdigest() == group["blocks"][i], (
            group["sampleRate"], i
        )
        samples += len(block) // 4
        digest.update(block)
    assert digest.hexdigest() == group["sha256"]
    print(group["sampleRate"], digest.hexdigest(), samples, "samples", flush=True)
    return samples


def main():
    if not __debug__:
        raise RuntimeError("Run without -O so that all replay checks are enabled.")
    expected = os.environ.get("ACID_SHA256", LOCAL_PIN)
    assert hashlib.sha256((FIXTURE / "dist/app.wasm").read_bytes()).hexdigest() == expected
    trials = json.loads((HERE / "out/trials.json").read_text())
    assert [g["sampleRate"] for g in trials] == [32000, 44100, 48000, 88200, 96000, 192000]
    assert sum(compare(group) for group in trials) == 9_386_374
    print("PASS 7,200 native blocks matched all 9,386,374 Web samples.")


if __name__ == "__main__":
    main()
