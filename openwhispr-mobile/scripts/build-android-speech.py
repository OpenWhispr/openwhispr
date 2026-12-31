#!/usr/bin/env python3
"""Build Sherpa and Moonshine against one ORT, and TinyASR; never package upstream JNI binaries."""
import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import zipfile

VERSION = "1.13.8"
ORT_VERSION = "1.28.2"
MOONSHINE_COMMIT = "234f60faa0eb388b01cdf7e60aca232af37aefda"
TINYASR_COMMIT = "c2e03f26442ab2e4b9e14c3919a85eede2f86d84"
TINYASR_TARGET = "aarch64-linux-android"
# File by file, because the commit's archive also holds 1.3 GB of models.
TINYASR_FILES = {
    "Cargo.toml": "5dab821465c3c5bdbdbc9ec7b6738b77385054771b2f769d0b907feeba013507",
    "include/tinyasr.h": "56637eb7785bbe79e38f97dc445ff47773f4f24ae1aa18bf379d1aec177962d5",
    "include/tinylid.h": "ec9f63396528f6cdd334b81620dc48c1bb9c0f6d0d1329cf3667b066a64d719b",
    "src/compat.rs": "614383a0ce7af31c866327faba418dab9911cd3c3124088af0a0e08b625fc3f0",
    "src/context.rs": "0532367a667e7239d198368f196b5be100102c4835544988f201de58a89ab531",
    "src/fbank.rs": "890d44a9b95c8713578043099470f6eb9c85f06bf65629a12eaba48e6a86b1f0",
    "src/ffi.rs": "353a6fa6b764f3860819cd976e811615df386f329b087ba0197a2d97574912ed",
    "src/file.rs": "5eda0b1b404576e085e2c12d82214f4dd0b97373c0f0c1d6054ef760a1ecc4ad",
    "src/kernels.rs": "4d47ec9d2dccd5a5d1a97a9d86f155604392ae9f19b8d9da357fb84e36f6e08b",
    "src/lib.rs": "ca2a8fb8882f19071f30cc39184c22e3e5949ce3cd04a2841529a6a7dfaeab08",
    "src/lid/ffi.rs": "868efbf536ffe2bff50483eb9671a2dc0aaf35f7629926f7d1f97ab9db9b897a",
    "src/lid/gemm.rs": "96caced11bfc060be46114b151ea1289dd1b60891a49ff1754cfcb9ff3d8ccfa",
    "src/lid/mod.rs": "be8a8d08ce817d1617fa7d07f7d119a3efdf839cd8177856f458269746d00934",
    "src/model.rs": "ad99b47f7e30680a27dff64a12d36dddd22c01a65fab979826830461de5bac96",
    "src/no_std_runtime.rs": "33009222938f7172063f71c39ee6827112b08f41ca6ffc5d94676c7a70f597e7",
    "src/onnx.rs": "0317d82b2f81170f25415414efe17d28d341ffe9150f78d665255a1a03ee0245",
    "src/par.rs": "3549556d97823388fa3270cc1620687265a1fd7fafe4bd8b07ff99a20d21c05c",
    "src/pool.rs": "9d4519d57b8d08dfcca6f54c05cb25c200ad59b3e8a228733bffa9c4e9926e24",
    "src/session.rs": "1a5e2778bfc1f4bb550ed55d8299c759e45f5fadb90a6ef24c5b940d302b3285",
    "src/text.rs": "2e4042106043cf88d0353242b1ae67ea4922e1cbea4c97b443ce86d08013f3d2",
    "src/tinypar.rs": "0ecdbedf6b90130b2c075ea3daa425decc0f2a87e8d0f306e78a644c487ea694",
    "src/vad.rs": "edc328e0feb44cade8e3d4678bd666413e79c427328815f5d825bde184d2a819",
    "src/zapformer.rs": "45c60a80cbef8e01ff36adfeca3df5edd9d924c8a241f7d2cc0a51a2526ca984",
}
DOWNLOADS = {
    "moonshine-source.tar.gz": (
        f"https://codeload.github.com/moonshine-ai/moonshine/tar.gz/{MOONSHINE_COMMIT}",
        "6bd927a48234dced3cc6f208522fe176c248686e9283273c51eddc8d7994e001",
    ),
    "moonshine.aar": (
        "https://repo.maven.apache.org/maven2/ai/moonshine/moonshine-voice/0.1.5/moonshine-voice-0.1.5.aar",
        "ee2d95c21150683c743db8f3aef66281fd5408bcefc94be3ca1d2545ada1f571",
    ),
    "source.tar.gz": (
        f"https://github.com/k2-fsa/sherpa-onnx/archive/refs/tags/v{VERSION}.tar.gz",
        "b0374cc56dbc186d442ae73d5de743bb092470b640c4c50ce7b029044c0c4fa8",
    ),
    "bindings.aar": (
        f"https://github.com/k2-fsa/sherpa-onnx/releases/download/v{VERSION}/sherpa-onnx-{VERSION}.aar",
        "633c24321e06b1fe79feafa03ea16cbc0f8a286641e2da3559bac91bdb13bd96",
    ),
    "onnxruntime.zip": (
        f"https://github.com/csukuangfj/onnxruntime-libs/releases/download/v{ORT_VERSION}/onnxruntime-android-{ORT_VERSION}.zip",
        "01518867f78241138b6aa25925802e843a4fa9085af8d303d49e35bbb52aff4d",
    ),
    **{
        f"tinyasr-{TINYASR_COMMIT}/{name}": (
            f"https://raw.githubusercontent.com/dkaraush/tinyasr/{TINYASR_COMMIT}/{name}",
            expected,
        )
        for name, expected in TINYASR_FILES.items()
    },
}


def run(*args, **kwargs):
    subprocess.run([str(arg) for arg in args], check=True, **kwargs)


def download(cache, filename):
    url, expected = DOWNLOADS[filename]
    path = cache / filename
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(".download")
        run("curl", "--fail", "--location", "--retry", "3", "--output", temporary, url)
        temporary.replace(path)
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    if digest.hexdigest() != expected:
        raise RuntimeError(f"Checksum mismatch: {path}. Remove it and retry.")
    return path


def find_cargo():
    """Gradle may not see the shell's PATH, so also look where rustup installs."""
    cargo_home = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo"))
    for path in (None, cargo_home / "bin"):
        cargo = shutil.which("cargo", path=path)
        rustc = cargo and shutil.which("rustc", path=Path(cargo).parent)
        if not rustc:
            continue
        libraries = subprocess.run([rustc, "--print", "target-libdir", "--target", TINYASR_TARGET],
                                   capture_output=True, text=True)
        if libraries.returncode == 0 and Path(libraries.stdout.strip()).is_dir():
            return cargo, rustc
    raise SystemExit(f"TinyASR needs Rust 1.85 or newer. Install it from https://rustup.rs, then run: "
                     f"rustup target add {TINYASR_TARGET}")


def build_tinyasr(rust, ndk, bridge, cache, destination):
    cargo, rustc = rust
    source = cache / f"tinyasr-{TINYASR_COMMIT}"
    build = cache / f"tinyasr-build-{TINYASR_COMMIT}"
    run(cargo, "--config", f"build.rustc='{rustc}'", "rustc", "--offline", "--release", "--lib",
        "--crate-type", "staticlib", "--features", "c-api",
        "--target", TINYASR_TARGET, "--manifest-path", source / "Cargo.toml", "--target-dir", build)
    clang = next(ndk.glob("toolchains/llvm/prebuilt/*/bin/clang"))
    run(clang, f"--target={TINYASR_TARGET}24", "-O2", "-fPIC", "-shared", "-Wall", "-Wextra", "-Werror",
        "-I", source / "include", bridge, build / TINYASR_TARGET / "release/libtinyasr.a",
        "-Wl,--exclude-libs,ALL", "-Wl,--gc-sections", "-Wl,--no-undefined", "-Wl,-z,max-page-size=16384",
        "-lm", "-ldl", "-o", destination / "libtinyasr-jni.so")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sdk", required=True, type=Path)
    parser.add_argument("--ndk", required=True, type=Path)
    parser.add_argument("--cache", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--tinyasr-bridge", required=True, type=Path)
    parser.add_argument("--abis", default="arm64-v8a")
    args = parser.parse_args()
    abis = args.abis.split(",")
    if not set(abis) <= {"arm64-v8a", "armeabi-v7a", "x86_64", "x86"}:
        parser.error("Unsupported Android ABI")
    cmake = args.sdk / "cmake/3.22.1/bin/cmake"
    ninja = cmake.with_name("ninja")
    toolchain = args.ndk / "build/cmake/android.toolchain.cmake"
    if not cmake.exists() or not toolchain.exists():
        parser.error("Install CMake 3.22.1 and the project NDK through Android SDK Manager")
    # Only arm64-v8a is shipped. The app hides the model on other ABIs.
    rust = find_cargo() if "arm64-v8a" in abis else None
    cache = args.cache / VERSION
    cache.mkdir(parents=True, exist_ok=True)
    args.output.mkdir(parents=True, exist_ok=True)
    archives = {name: download(cache, name) for name in DOWNLOADS}
    source = cache / "source"
    if not source.exists():
        temporary = cache / "source-extract"
        temporary.mkdir(exist_ok=True)
        run("tar", "-xzf", archives["source.tar.gz"], "--strip-components=1", "-C", temporary)
        temporary.rename(source)
    ort = cache / "onnxruntime"
    # Only Kotlin bindings are taken from the AAR. Its TTS-enabled JNI is excluded.
    with zipfile.ZipFile(archives["bindings.aar"]) as archive:
        (args.output / "classes.jar").write_bytes(archive.read("classes.jar"))
    with zipfile.ZipFile(archives["moonshine.aar"]) as archive:
        (args.output / "moonshine.jar").write_bytes(archive.read("classes.jar"))
    moonshine = cache / f"moonshine-{MOONSHINE_COMMIT}"
    if not moonshine.exists():
        temporary = cache / "moonshine-extract"
        temporary.mkdir(exist_ok=True)
        run("tar", "-xzf", archives["moonshine-source.tar.gz"], "--strip-components=1",
            "--exclude=*/core/third-party/onnxruntime/lib/*", "-C", temporary)
        temporary.rename(moonshine)
    with zipfile.ZipFile(archives["onnxruntime.zip"]) as archive:
        for info in archive.infolist():
            if info.filename.startswith("headers/") or any(
                info.filename == f"jni/{abi}/libonnxruntime.so" for abi in abis
            ):
                archive.extract(info, ort)
    for abi in abis:
        build = cache / f"build-meetings-{abi}"
        env = {
            **os.environ,
            "SHERPA_ONNXRUNTIME_LIB_DIR": str(ort / "jni" / abi),
            "SHERPA_ONNXRUNTIME_INCLUDE_DIR": str(ort / "headers"),
        }
        run(cmake, "-S", source, "-B", build, "-G", "Ninja",
            f"-DCMAKE_MAKE_PROGRAM={ninja}", f"-DCMAKE_TOOLCHAIN_FILE={toolchain}",
            f"-DANDROID_ABI={abi}", "-DANDROID_PLATFORM=android-24",
            "-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON", "-DCMAKE_BUILD_TYPE=Release",
            "-DBUILD_SHARED_LIBS=ON", "-DSHERPA_ONNX_ENABLE_JNI=ON",
            "-DSHERPA_ONNX_ENABLE_TTS=OFF", "-DSHERPA_ONNX_ENABLE_SPEAKER_DIARIZATION=ON",
            "-DSHERPA_ONNX_ENABLE_C_API=OFF", "-DSHERPA_ONNX_ENABLE_BINARY=OFF",
            "-DSHERPA_ONNX_ENABLE_PYTHON=OFF", "-DSHERPA_ONNX_ENABLE_TESTS=OFF",
            "-DSHERPA_ONNX_ENABLE_PORTAUDIO=OFF", "-DSHERPA_ONNX_ENABLE_WEBSOCKET=OFF",
            "-DSHERPA_ONNX_LINK_LIBSTDCPP_STATICALLY=OFF", env=env)
        run(cmake, "--build", build, "--target", "sherpa-onnx-jni", "--parallel", "4", env=env)
        library = build / "lib/libsherpa-onnx-jni.so"
        data = library.read_bytes()
        if any(marker in data for marker in (b"espeak_ng", b"espeak-ng-data", b"PiperPhonemes")):
            raise RuntimeError("Speech runtime unexpectedly contains speech-synthesis code")
        destination = args.output / "jni" / abi
        destination.mkdir(parents=True, exist_ok=True)
        shutil.copy2(library, destination)
        shutil.copy2(ort / "jni" / abi / "libonnxruntime.so", destination)
        # Upstream CMake assigns this path internally. Rebuild instead of mixing
        # the AAR's ORT 1.23.2 imports with Sherpa's ORT 1.28.2 exports.
        moonshine_abi = "arm64" if abi == "arm64-v8a" else abi
        moonshine_ort = moonshine / "core/third-party/onnxruntime/lib/android" / moonshine_abi
        moonshine_ort.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ort / "jni" / abi / "libonnxruntime.so", moonshine_ort)
        moonshine_build = cache / f"moonshine-build-{MOONSHINE_COMMIT}-{abi}"
        run(cmake, "-S", moonshine / "core", "-B", moonshine_build, "-G", "Ninja",
            f"-DCMAKE_MAKE_PROGRAM={ninja}", f"-DCMAKE_TOOLCHAIN_FILE={toolchain}",
            f"-DANDROID_ABI={abi}", "-DANDROID_PLATFORM=android-26", "-DANDROID_STL=c++_shared",
            "-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON", "-DCMAKE_BUILD_TYPE=Release")
        run(cmake, "--build", moonshine_build, "--target", "moonshine-jni", "--parallel", "4")
        shutil.copy2(moonshine_build / "libmoonshine.so", destination)
        shutil.copy2(moonshine_build / "moonshine-jni/libmoonshine-jni.so", destination)
        if abi == "arm64-v8a":
            build_tinyasr(rust, args.ndk, args.tinyasr_bridge, cache, destination)
    print(f"Speech runtimes ready for {', '.join(abis)}")


if __name__ == "__main__":
    main()
