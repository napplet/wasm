"""Independent native host for two trusted local test builds. No browser, JS or WASI.

This checks the portable ABI and the fixture-specific value subset. It is not
an installer, a general CBOR validator or a sandbox for untrusted artifacts.
"""

import hashlib
import json
from pathlib import Path

import cbor2
import wasmtime as wasm

HERE = Path(__file__).resolve().parent
CASES = json.loads((HERE / "turns.json").read_text(encoding="utf-8"))


def digest(data):
    return hashlib.sha256(data).hexdigest()


def run(name, observe_frame=None):
    """Replay the same inputs as the browser and report each completed turn."""
    turns = CASES[name]
    boot = turns[0][1]
    dist = HERE.parents[1] / "examples" / name / "dist"
    binary = (dist / "app.wasm").read_bytes()
    event = json.loads((dist / "manifest.json").read_text(encoding="utf-8"))
    tags = event["tags"]
    fields = dict(tags)
    required = {domain for key, domain in tags if key == "R"}
    declared = {domain for key, domain in tags if key in ("R", "O")}
    domains = set(boot["domains"])
    if (event["kind"] != 1063 or fields["projection"] != "napplet-wasm/1"
            or fields["surface"] != boot["surface"] or fields["size"] != str(len(binary))
            or fields["x"] != digest(binary) or fields["ox"] != fields["x"]
            or not required <= domains <= declared):
        raise ValueError("Unexpected local fixture or domains")

    # Fuel covers initialization and resets independently for every delivery.
    config = wasm.Config()
    config.consume_fuel = True
    engine = wasm.Engine(config)
    store = wasm.Store(engine)
    store.set_limits(memory_size=64 << 20, table_elements=65536, instances=1)
    linker = wasm.Linker(engine)
    current = None

    def read(ptr, size):
        if current is None:
            raise RuntimeError("Import outside receive")
        offset, length = ptr & 0xFFFFFFFF, size & 0xFFFFFFFF
        if offset + length > memory.data_len(store):
            raise ValueError("Guest range out of bounds")
        return bytes(memory.read(store, offset, offset + length))

    def has(ptr, size):
        try:
            return int(read(ptr, size).decode("utf-8") in domains)
        except UnicodeDecodeError:
            return 0

    def send(ptr, size):
        message = cbor2.loads(read(ptr, size))
        if message["type"].split(".", 1)[0] not in domains:
            return 1
        current["messages"].append(message)
        return 0

    def present(ptr, width, height):
        if not (0 < width <= 4096 and 0 < height <= 4096 and width * height <= 4194304):
            return 2
        if "frame" in current:
            return 3
        rgba = read(ptr, width * height * 4)
        current["frame"] = {"width": width, "height": height, "sha256": digest(rgba)}
        if observe_frame:
            observe_frame(width, height, rgba)
        return 0

    def request_frame():
        current["requestFrame"] = True
        return 0

    def ui(ptr, size):
        record = {"cursor": "default", "textInput": False, "actions": []}
        record.update(cbor2.loads(read(ptr, size)))
        for action in record["actions"]:
            action.setdefault("disabled", False)
        current["ui"] = record
        return 0

    def bind(function, arity):
        i32 = wasm.ValType.i32()
        linker.define_func("napplet_v1", function.__name__, wasm.FuncType([i32] * arity, [i32]), function)

    bind(has, 2)
    bind(send, 2)
    if boot["surface"] == "rgba8":
        bind(present, 3)
        bind(request_frame, 0)
        bind(ui, 2)

    module = wasm.Module(engine, binary)
    store.set_fuel(500_000_000)
    exports = linker.instantiate(store, module).exports(store)
    memory = exports["memory"]
    receipts = []
    for kind, value in turns:
        store.set_fuel(500_000_000)
        payload = cbor2.dumps(value)
        offset = exports["napplet_alloc"](store, len(payload)) & 0xFFFFFFFF
        memory.write(store, payload, offset)
        current = {"messages": []}
        exports["napplet_receive"](store, kind, offset, len(payload))
        receipts.append(current)
        current = None
    return {"module": digest(binary), "turns": receipts}


if __name__ == "__main__":
    print(json.dumps({name: run(name) for name in CASES}))
