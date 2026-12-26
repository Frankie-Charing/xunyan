"""Download the publisher's model on request, or transcribe a local clip offline."""
import json
from hashlib import sha256
from pathlib import Path
import sys


def main():
    command, directory, *args = sys.argv[1:]
    if command == "download":
        from huggingface_hub import snapshot_download

        snapshot_download(
            repo_id="Systran/faster-whisper-small",
            revision="536b0662742c02347bc0e980a01041f333bce120",
            local_dir=directory,
            allow_patterns=["config.json", "model.bin", "tokenizer.json", "vocabulary.txt", "preprocessor_config.json"],
        )
        digest = sha256()
        model = Path(directory) / "model.bin"
        with model.open("rb") as blob:
            for block in iter(lambda: blob.read(1024 * 1024), b""):
                digest.update(block)
        if digest.hexdigest() != "3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671":
            model.unlink()
            raise ValueError("Model checksum mismatch")
        (Path(directory) / ".verified").write_text("536b0662742c02347bc0e980a01041f333bce120", encoding="ascii")
        return

    if command != "transcribe" or len(args) != 2:
        raise ValueError("Invalid commands")
    from faster_whisper import WhisperModel

    audio, output = args
    model = WhisperModel(directory, device="cpu", compute_type="int8", local_files_only=True)
    segments, _ = model.transcribe(audio, vad_filter=True, condition_on_previous_text=False, beam_size=3)
    text = "\n".join(segment.text.strip() for segment in segments if segment.text.strip())
    Path(output).write_text(json.dumps({"text": text}, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    main()
