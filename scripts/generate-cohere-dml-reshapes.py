"""Generate DirectML reshape patches from installed Cohere ONNX bundle directories.

Run with Python and the onnx package, passing the Nano and 2B bundle paths.
Only the generator needs Python. The app applies the generated changes in memory.
"""

import argparse
import hashlib
import json
import subprocess
from pathlib import Path

import onnx
from onnx import TensorProto, numpy_helper


def graph_patch(file):
    source = file.read_bytes()
    model = onnx.load(file, load_external_data=False)
    initializers = {tensor.name: tensor for tensor in model.graph.initializer}
    producers = {out: node for node in model.graph.node for out in node.output}

    def always_contains_minus_one(name):
        tensor = initializers.get(name)
        if tensor is not None:
            if tensor.data_type != TensorProto.INT64 or len(tensor.dims) != 1:
                return False
            return -1 in numpy_helper.to_array(tensor, base_dir=str(file.parent))
        node = producers.get(name)
        return (
            node is not None
            and node.domain in ("", "ai.onnx")
            and node.op_type == "Concat"
            and any(always_contains_minus_one(i) for i in node.input)
        )

    count = 0
    for node in model.graph.node:
        if node.domain not in ("", "ai.onnx") or node.op_type != "Reshape":
            continue
        if not always_contains_minus_one(node.input[1]):
            continue
        for attribute in node.attribute:
            if attribute.name == "allowzero" and attribute.i == 1:
                # ONNX forbids a literal zero together with an inferred dimension.
                # Switching to allowzero=0 preserves every valid target shape here.
                attribute.i = 0
                count += 1

    updated = model.SerializeToString()
    if len(updated) != len(source):
        raise ValueError(f"Unexpected protobuf size change in {file}")
    offsets = [i for i, (old, new) in enumerate(zip(source, updated)) if old != new]
    if len(offsets) != count or any(source[i] != 1 or updated[i] != 0 for i in offsets):
        raise ValueError(f"Unexpected protobuf changes in {file}")
    return hashlib.sha256(source).hexdigest(), {
        "sha256": hashlib.sha256(updated).hexdigest(),
        "offsets": offsets,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundles", nargs="+", type=Path)
    args = parser.parse_args()
    patches = {}
    for bundle in args.bundles:
        for stage in ("encoder", "cache_init", "decoder"):
            digest, patch = graph_patch(bundle / stage / "model.onnx")
            if patch["offsets"]:
                patches[digest] = patch
    repo = Path(__file__).resolve().parents[1]
    output = repo / "src/workers/cohereDmlReshapes.json"
    output.write_text(json.dumps(patches, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    subprocess.run(
        ["node", repo / "node_modules/prettier/bin/prettier.cjs", "--write", output],
        cwd=repo,
        check=True,
    )
