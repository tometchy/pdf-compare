#!/usr/bin/env python3
"""Generate chapter MP3s per TTS engine from Pandoc Markdown chapters.

No model weights or private credentials are embedded in the container.
User's volume at /book is always read-only; results and caches are in /out.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import unicodedata
import wave
from xml.sax.saxutils import escape as xml_escape

import requests
import yaml

ENGINES = ("edge", "piper", "azure", "gemini", "chatterbox")
# Chatterbox is substantially more sensitive to long passages.
CHUNK_LIMITS = {"edge": 1500, "piper": 1500, "azure": 1200, "gemini": 900, "chatterbox": 240}


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def run(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(list(args), check=True, capture_output=True, text=True)


def slug(text: str) -> str:
    ascii_name = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    return re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", ascii_name.lower())).strip("-")[:90] or "book"


def inline_text(items: list, notes: list[str] | None = None) -> str:
    parts = []
    for item in items:
        if not isinstance(item, dict):
            continue
        kind, c = item.get("t"), item.get("c")
        if kind == "Str":
            parts.append(c)
        elif kind in ("Space", "SoftBreak"):
            parts.append(" ")
        elif kind == "LineBreak":
            parts.append("\n")
        elif kind in ("Emph", "Strong", "Underline", "Strikeout", "SmallCaps", "Superscript", "Subscript"):
            parts.append(inline_text(c, notes))
        elif kind in ("Quoted", "Cite"):
            parts.append(inline_text(c[-1], notes))
        elif kind in ("Link", "Image"):
            parts.append(inline_text(c[1], notes))
        elif kind == "Span":
            parts.append(inline_text(c[1], notes))
        elif kind == "Code":
            parts.append(c[1])
        elif kind == "Math":
            parts.append(c[1])
        elif kind == "Note":
            if notes is not None:
                content, _ = blocks_to_paragraphs(c, include_notes=False)
                if content:
                    notes.append(" ".join(content))
        elif kind in ("RawInline",):
            pass
        elif kind == "SoftHyphen":
            pass
        # Unknown inline types are not fabricated into speech.
    return "".join(parts).strip()


def table_text(data: object) -> str:
    """Recover text from all table cells, including complex Pandoc tables."""
    output: list[str] = []
    def visit(node: object) -> None:
        if isinstance(node, dict):
            tag = node.get("t")
            if tag == "Str":
                output.append(str(node.get("c", "")))
            elif tag in ("Space", "SoftBreak", "LineBreak"):
                output.append(" ")
            elif tag == "Note":
                return
            elif tag in ("RawBlock", "RawInline"):
                return
            else:
                visit(node.get("c"))
                if tag in ("Plain", "Para", "Cell"):
                    output.append(" ")
        elif isinstance(node, (list, tuple)):
            for child in node:
                visit(child)
    visit(data)
    return re.sub(r"\s+", " ", "".join(output)).strip()


def blocks_to_paragraphs(blocks: list, include_notes: bool = False) -> tuple[list[str], list[str]]:
    paras: list[str] = []
    notes: list[str] = []
    def add(text: str) -> None:
        text = re.sub(r"[ \t]+", " ", text).strip()
        if text:
            paras.append(text)
    note_store = notes if include_notes else None
    for block in blocks:
        kind, c = block.get("t"), block.get("c")
        if kind in ("Para", "Plain"):
            add(inline_text(c, note_store))
        elif kind == "Header":
            add(inline_text(c[2], note_store))
        elif kind == "LineBlock":
            add("\n".join(inline_text(line, note_store) for line in c))
        elif kind in ("BlockQuote",):
            sub, sub_notes = blocks_to_paragraphs(c, include_notes)
            paras.extend(sub); notes.extend(sub_notes)
        elif kind in ("Div", "Figure"):
            sub, sub_notes = blocks_to_paragraphs(c[-1], include_notes)
            paras.extend(sub); notes.extend(sub_notes)
        elif kind == "BulletList":
            for point in c:
                sub, sub_notes = blocks_to_paragraphs(point, include_notes)
                paras.extend(sub); notes.extend(sub_notes)
        elif kind == "OrderedList":
            for i, point in enumerate(c[1], start=c[0][0]):
                sub, sub_notes = blocks_to_paragraphs(point, include_notes)
                if sub:
                    sub[0] = f"{i}. {sub[0]}"
                paras.extend(sub); notes.extend(sub_notes)
        elif kind == "DefinitionList":
            for term, definitions in c:
                add(inline_text(term, note_store))
                for definition in definitions:
                    sub, sub_notes = blocks_to_paragraphs(definition, include_notes)
                    paras.extend(sub); notes.extend(sub_notes)
        elif kind == "Table":
            add(table_text(c))
        # Ignore horizontal rules, hidden raw HTML, source comments.
    return paras, notes


def read_book(repo: Path, include_footnotes: bool) -> tuple[str, str, list[tuple[str, list[str]]]]:
    chapters = sorted((repo / "chapters").glob("*.md"))
    if not chapters:
        raise ValueError(f"Nie znaleziono chapters/*.md w katalogu {repo}")
    metadata_path = repo / "metadata.yml"
    metadata = (next(yaml.safe_load_all(metadata_path.read_text(encoding="utf-8")), {}) if metadata_path.exists() else {})
    metadata = metadata if isinstance(metadata, dict) else {}
    title = str(metadata.get("title") or repo.name or "Audiobook")
    author = str(metadata.get("author") or "")
    output: list[tuple[str, list[str]]] = []
    for chapter in chapters:
        result = run("pandoc", "-f", "markdown+smart", "-t", "json", str(chapter))
        doc = json.loads(result.stdout)
        paras, notes = blocks_to_paragraphs(doc.get("blocks", []), include_footnotes)
        if notes:
            paras.extend(["Przypisy do rozdziału."] + notes)
        if paras:
            output.append((chapter.name, paras))
    if not output:
        raise ValueError("Nie udało się wyodrębnić tekstu z plików Markdown")
    return title, author, output


def split_long(text: str, limit: int) -> list[str]:
    """Split without deleting words; prefer sentence and word boundaries."""
    if len(text) <= limit:
        return [text]
    units = re.split(r"(?<=[.!?;:])\s+(?=[A-ZĄĆĘŁŃÓŚŹŻ0-9„«\"'‘“])", text)
    result: list[str] = []
    buf = ""
    for unit in units:
        if len(unit) > limit:
            if buf:
                result.append(buf); buf = ""
            words = unit.split()
            for word in words:
                if len(word) > limit:
                    if buf:
                        result.append(buf); buf = ""
                    result.extend(word[i:i+limit] for i in range(0, len(word), limit))
                elif not buf:
                    buf = word
                elif len(buf) + 1 + len(word) <= limit:
                    buf += " " + word
                else:
                    result.append(buf); buf = word
        elif not buf:
            buf = unit
        elif len(buf) + 1 + len(unit) <= limit:
            buf += " " + unit
        else:
            result.append(buf); buf = unit
    if buf:
        result.append(buf)
    return result


def chunks_from_paragraphs(paragraphs: list[str], limit: int) -> list[str]:
    result: list[str] = []
    current = ""
    for para in paragraphs:
        for piece in split_long(para, limit):
            if not current:
                current = piece
            elif len(current) + 2 + len(piece) <= limit:
                current += "\n\n" + piece
            else:
                result.append(current); current = piece
    if current:
        result.append(current)
    return result


def env(name: str) -> str:
    return os.environ.get(name, "").strip()


class Synthesizer:
    def __init__(self, engine: str, args: argparse.Namespace, out: Path):
        self.engine, self.args, self.out = engine, args, out
        self.piper = None
        self.chatterbox = None
        self.gemini = None

    @property
    def config(self) -> dict:
        a = self.args
        config = {"engine": self.engine, "version": 2}
        if self.engine in ("edge", "azure"):
            config.update(voice=a.ms_voice, rate=a.ms_rate)
        if self.engine == "azure":
            config.update(region=env("AZURE_SPEECH_REGION"))
        if self.engine == "piper":
            config.update(voice=a.piper_voice)
        if self.engine == "gemini":
            config.update(voice=a.gemini_voice, model=a.gemini_model, style=a.gemini_style)
        if self.engine == "chatterbox":
            config.update(model="multilingual-v3", device=a.device, voice_prompt=a.chatterbox_voice or "")
        return config

    def prepare(self) -> None:
        a = self.args
        if self.engine == "piper":
            from piper.voice import PiperVoice
            models = self.out / ".models" / "piper"
            models.mkdir(parents=True, exist_ok=True)
            model_path = models / (a.piper_voice + ".onnx")
            if not model_path.is_file():
                log("  Pobieram model głosu Piper (jednorazowo) ...")
                subprocess.run([sys.executable, "-m", "piper.download_voices", "--data-dir", str(models), a.piper_voice], check=True)
            self.piper = PiperVoice.load(str(model_path))
        elif self.engine == "gemini":
            from google import genai
            self.gemini = genai.Client(api_key=env("GEMINI_API_KEY") or env("GOOGLE_API_KEY"), http_options={"api_version": "v1beta"})
        elif self.engine == "chatterbox":
            from chatterbox.mtl_tts import ChatterboxMultilingualTTS
            import torch
            device = a.device if a.device != "auto" else ("cuda" if torch.cuda.is_available() else "cpu")
            log(f"  Ładuję Chatterbox Multilingual V3 (device={device}); pobranie wag może potrwać ...")
            self.chatterbox = ChatterboxMultilingualTTS.from_pretrained(device=device, t3_model="v3")

    def synthesize(self, text: str, raw_path: Path) -> None:
        a = self.args
        if self.engine == "edge":
            import edge_tts
            asyncio.run(edge_tts.Communicate(text=text, voice=a.ms_voice, rate=a.ms_rate).save(str(raw_path)))
        elif self.engine == "azure":
            region, key = env("AZURE_SPEECH_REGION"), env("AZURE_SPEECH_KEY")
            # F0 (free) resource recommended. Subscription tier cannot be reliably queried using its key.
            xml = (f'<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="pl-PL">'
                   f'<voice name="{xml_escape(a.ms_voice, {chr(34): "&quot;"})}"><prosody rate="{xml_escape(a.ms_rate, {chr(34): "&quot;"})}">'
                   f'{xml_escape(text).replace(chr(10), " ")}</prosody></voice></speak>')
            url = f"https://{region}.tts.speech.microsoft.com/cognitiveservices/v1"
            response = requests.post(url, data=xml.encode("utf-8"), timeout=120, headers={
                "Ocp-Apim-Subscription-Key": key, "Content-Type": "application/ssml+xml",
                "X-Microsoft-OutputFormat": "audio-24khz-96kbitrate-mono-mp3",
                "User-Agent": "audiobook-docker/1.0",
            })
            response.raise_for_status()
            raw_path.write_bytes(response.content)
        elif self.engine == "piper":
            with wave.open(str(raw_path), "wb") as file:
                self.piper.synthesize_wav(text, file)
        elif self.engine == "gemini":
            interaction = self.gemini.interactions.create(
                model=a.gemini_model,
                input=[{"type": "user_input", "content": [{"type": "text", "text": text,
                         "annotations": [{"type": "speech_metadata", "style": a.gemini_style}]}]}],
                response_format={"type": "audio"},
                generation_config={"speech_config": [{"voice": a.gemini_voice}]},
            )
            audio = interaction.output_audio
            if audio is None or not audio.data:
                raise RuntimeError("Gemini nie zwrócił audio (brak output_audio.data)")
            raw_path.write_bytes(base64.b64decode(audio.data))
        elif self.engine == "chatterbox":
            import torch
            prompt = a.chatterbox_voice
            kwargs = {"language_id": "pl"}
            if prompt:
                kwargs["audio_prompt_path"] = prompt
            with torch.inference_mode():
                tensor = self.chatterbox.generate(text, **kwargs)
            samples = tensor.squeeze().clamp(-1.0, 1.0).mul(32767).short().cpu().numpy()
            with wave.open(str(raw_path), "wb") as out:
                out.setnchannels(1)
                out.setsampwidth(2)
                out.setframerate(self.chatterbox.sr)
                out.writeframes(samples.tobytes())
        else:
            raise ValueError(self.engine)
        if not raw_path.is_file() or raw_path.stat().st_size < 500:
            raise RuntimeError(f"Pusty albo uszkodzony wynik TTS dla {self.engine}")


def normalize_segment(raw_path: Path, output: Path, pause: float) -> None:
    tmp = output.with_suffix(".tmp.mp3")
    cmd = ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
           "-i", str(raw_path), "-af", f"apad=pad_dur={pause:.2f}",
           "-ar", "24000", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "80k", str(tmp)]
    try:
        subprocess.run(cmd, check=True, capture_output=True)
        if tmp.stat().st_size < 500:
            raise RuntimeError("ffmpeg utworzył pusty plik")
        tmp.replace(output)
    finally:
        tmp.unlink(missing_ok=True)


def concat_mp3(segments: list[Path], target: Path, title: str, author: str,
               album: str = "", track: int = 0, max_bytes: int | None = None) -> None:
    if not segments:
        raise RuntimeError("Brak fragmentów audio")
    target.parent.mkdir(parents=True, exist_ok=True)
    # The concat demuxer accepts absolute paths; use a list kept under /out.
    manifest = target.with_suffix(".concat.txt")
    def quote_path(p: Path) -> str:
        return "'" + str(p.resolve()).replace("'", "'\\''") + "'"
    manifest.write_text("".join("file " + quote_path(p) + "\n" for p in segments), encoding="utf-8")
    tmp = target.with_suffix(".tmp.mp3")
    cmd = ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
           "-f", "concat", "-safe", "0", "-i", str(manifest), "-vn",
           "-c:a", "copy", "-id3v2_version", "3", "-metadata", f"title={title}",
           "-metadata", f"artist={author}", "-metadata", f"album={album or title}",
           "-metadata", f"track={track}", str(tmp)]
    try:
        subprocess.run(cmd, check=True, capture_output=True)
        if tmp.stat().st_size < 500:
            raise RuntimeError("ffmpeg nie utworzył audiobooka")
        if max_bytes is not None and tmp.stat().st_size > max_bytes:
            raise RuntimeError(f"Plik przekracza limit {max_bytes} bajtów: {target.name}")
        tmp.replace(target)
    finally:
        tmp.unlink(missing_ok=True)
        manifest.unlink(missing_ok=True)


def enabled(engine: str) -> tuple[bool, str]:
    if engine == "azure" and not (env("AZURE_SPEECH_KEY") and env("AZURE_SPEECH_REGION")):
        return False, "brak AZURE_SPEECH_KEY / AZURE_SPEECH_REGION"
    if engine == "gemini" and not (env("GEMINI_API_KEY") or env("GOOGLE_API_KEY")):
        return False, "brak GEMINI_API_KEY / GOOGLE_API_KEY"
    if engine == "chatterbox":
        try:
            import chatterbox.mtl_tts  # noqa: F401
        except Exception as exc:
            return False, f"Chatterbox niedostępny; zbuduj --target chatterbox: {type(exc).__name__}: {exc}"
    return True, ""


def error_text(exc: Exception) -> str:
    message = f"{type(exc).__name__}: {exc}"
    if isinstance(exc, subprocess.CalledProcessError) and exc.stderr:
        detail = exc.stderr.decode(errors="replace") if isinstance(exc.stderr, bytes) else exc.stderr
        message += "\\n" + detail[-3000:]
    for name in ("AZURE_SPEECH_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"):
        secret = env(name)
        if secret:
            message = message.replace(secret, "[REDACTED]")
    return message


def group_segments(segments: list[Path], max_bytes: int) -> list[list[Path]]:
    """Group without dropping/reencoding any frames; reserve 64 KiB for muxing."""
    budget = max_bytes - 65536
    groups: list[list[Path]] = []
    current: list[Path] = []
    size = 0
    for path in segments:
        n = path.stat().st_size
        if n > budget:
            raise RuntimeError(f"Fragment {path.name} jest za duży; zmniejsz --chunk-chars")
        if current and size + n > budget:
            groups.append(current)
            current, size = [], 0
        current.append(path)
        size += n
    if current:
        groups.append(current)
    return groups


def generate(engine: str, book: list[tuple[str, list[str]]], title: str, author: str,
             out: Path, a: argparse.Namespace) -> list[Path]:
    s = Synthesizer(engine, a, out)
    prepared = False
    limit = min(a.chunk_chars, CHUNK_LIMITS[engine])
    chapters = []
    for name, paras in book:
        if a.sample_chars:
            sample = "\n\n".join(paras)
            sample = sample[:a.sample_chars].rsplit(" ", 1)[0] or sample[:a.sample_chars]
            # Only the first chapter in sample mode.
            chapters = [(name, [sample])]
            break
        chapters.append((name, paras))
    workdir = out / ".parts" / (slug(title) + "-" + engine)
    workdir.mkdir(parents=True, exist_ok=True)
    manifest = []
    targets: list[Path] = []
    cache_hits = 0
    track = 0
    suffix = "-sample" if a.sample_chars else ""
    destination = out / f"{slug(title)}-{engine}{suffix}-chapters"
    max_bytes = a.max_mb * 1_000_000
    total = sum(len(chunks_from_paragraphs(paras, limit)) for _, paras in chapters)
    number = 0
    for idx, (name, paragraphs) in enumerate(chapters, start=1):
        segments: list[Path] = []
        for part, text in enumerate(chunks_from_paragraphs(paragraphs, limit), start=1):
            number += 1
            digest = hashlib.sha256(json.dumps([s.config, text, a.pause], ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:16]
            path = workdir / f"{idx:03d}_{part:03d}_{digest}.mp3"
            manifest.append({"chapter": name, "part": part, "chars": len(text), "file": path.name})
            segments.append(path)
            if path.is_file() and path.stat().st_size > 1000:
                cache_hits += 1
                log(f"  [{number}/{total}] cache: {name} #{part}")
                continue
            if a.cache_only:
                raise RuntimeError(f"Brak fragmentu cache: {path}. Nie wywołano TTS.")
            if not prepared:
                s.prepare()
                prepared = True
            log(f"  [{number}/{total}] nagrywam: {name} #{part} ({len(text)} znaków)")
            raw = workdir / (f".partial-{os.getpid()}-{number}." + ("mp3" if engine in ("azure", "edge") else "wav"))
            try:
                for attempt in range(1, a.retries + 1):
                    try:
                        s.synthesize(text, raw)
                        normalize_segment(raw, path, a.pause)
                        if engine == "edge" and a.edge_delay:
                            time.sleep(a.edge_delay)
                        break
                    except Exception as exc:
                        status = getattr(exc, "status", None) or getattr(exc, "code", None)
                        if isinstance(exc, requests.HTTPError) and exc.response is not None:
                            status = exc.response.status_code
                        # Authentication, invalid requests and paid-service quotas require operator action.
                        if attempt == a.retries or str(status) in ("400", "401", "403", "404") or (
                                engine in ("azure", "gemini") and str(status) == "429"):
                            raise
                        delay = min(120, 10 * (2 ** (attempt - 1)))
                        log(f"  Nieudana próba {attempt}/{a.retries}: {error_text(exc)[:500]}, ponawiam za {delay}s")
                        time.sleep(delay)
            finally:
                raw.unlink(missing_ok=True)
        # Every complete source chapter is immediately playable; oversized chapters
        # are split only at cached segment boundaries. Leave margin for ID3 headers.
        groups = group_segments(segments, max_bytes)
        chapter_name = slug(Path(name).stem)
        chapter_title = paragraphs[0].splitlines()[0]
        for group_idx, group in enumerate(groups, 1):
            track += 1
            part_suffix = f"-part-{group_idx:03d}" if len(groups) > 1 else ""
            target = destination / f"{idx:03d}-chapter-{chapter_name}{part_suffix}.mp3"
            tagged_title = f"{track:03d} - {chapter_title}"
            if part_suffix:
                tagged_title += f" ({group_idx}/{len(groups)})"
            concat_mp3(group, target, tagged_title, author, title, track, max_bytes)
            targets.append(target)
            log(f"  OK rozdział: {target.name} ({target.stat().st_size} B)")
    log(f"  Cache: {cache_hits}/{total} fragmentów; nowych: {total-cache_hits}")
    manifest_path = workdir / "manifest.json"
    manifest_path.write_text(json.dumps({"title": title, "engine": engine, "config": s.config,
                                          "parts": manifest}, ensure_ascii=False, indent=2), encoding="utf-8")
    # Do not leave old generated tracks after source files or split sizes change.
    for old in destination.glob("[0-9][0-9][0-9]*-chapter-*.mp3"):
        if old not in targets:
            old.unlink()
    return targets


def main() -> int:
    p = argparse.ArgumentParser(description="Audiobook Markdown -> MP3: Edge, Piper, Azure, Gemini, Chatterbox")
    p.add_argument("--repo", type=Path, default=Path("/book"), help="Katalog repo z chapters/*.md")
    p.add_argument("--out", type=Path, default=Path("/out"), help="Katalog wyjściowy")
    p.add_argument("--engines", default="all", help="all lub lista: edge,piper,azure,gemini,chatterbox")
    p.add_argument("--sample-chars", type=int, default=0, help="Krótka próbka zamiast całej książki, np. 800")
    p.add_argument("--chunk-chars", type=int, default=1500, help="Górny limit znaków w jednym wywołaniu")
    p.add_argument("--include-footnotes", action="store_true", help="Przeczytaj też przypisy na końcu rozdziału")
    p.add_argument("--ms-voice", default="pl-PL-MarekNeural", help="Głos Azure/Edge")
    p.add_argument("--ms-rate", default="-5%", help="Tempo Azure/Edge, np. -5%%")
    p.add_argument("--piper-voice", default="pl_PL-darkman-medium")
    p.add_argument("--gemini-model", default="gemini-3.8-flash-tts")
    p.add_argument("--gemini-voice", default="Kore", help="Google voice name")
    p.add_argument("--gemini-style", default="calm, clear, measured audiobook narration in Polish")
    p.add_argument("--chatterbox-voice", default="", help="Opcjonalny polski WAV 10-15 s, np. /book/narrator.wav")
    p.add_argument("--device", choices=("auto", "cpu", "cuda"), default="auto")
    p.add_argument("--pause", type=float, default=0.35, help="Cisza między fragmentami w sekundach")
    p.add_argument("--retries", type=int, default=3)
    p.add_argument("--cache-only", action="store_true", help="Nie wywołuj TTS, składaj wyłącznie zapisane fragmenty")
    p.add_argument("--max-mb", type=int, default=49, help="Limit dziesiętny MB na plik, 1–99 (domyślnie 49)")
    p.add_argument("--edge-delay", type=float, default=1.0, help="Przerwa między nowymi żądaniami Edge w sekundach")
    a = p.parse_args()
    if not 0 <= a.pause <= 4 or a.chunk_chars < 100 or a.retries < 1 or a.sample_chars < 0 or not 1 <= a.max_mb <= 99 or not 0 <= a.edge_delay <= 120:
        p.error("Nieprawidłowe parametry liczbowe")
    engines = list(ENGINES) if a.engines == "all" else list(dict.fromkeys(e.strip().lower() for e in a.engines.split(",") if e.strip()))
    if not engines or any(e not in ENGINES for e in engines):
        p.error("Nieznany silnik: wybierz spośród " + ",".join(ENGINES))
    repo = a.repo.resolve()
    a.out.mkdir(parents=True, exist_ok=True)
    out = a.out.resolve()
    title, author, book = read_book(repo, a.include_footnotes)
    log(f"Książka: {title} | {len(book)} części | {sum(len(p) for _, p in book)} akapitów | {sum(len(x) for _, ps in book for x in ps)} znaków")
    log("UWAGA: Azure/Gemini mogą naliczać opłaty na kontach płatnych. Używaj wyłącznie darmowych planów F0 / Free.")
    results = {}
    failures = 0
    for engine in engines:
        active, reason = (True, "") if a.cache_only else enabled(engine)
        if not active:
            log(f"SKIP {engine}: {reason}")
            results[engine] = {"status": "skipped", "reason": reason}
            if a.engines != "all":
                failures += 1
            continue
        log(f"=== {engine.upper()} ===")
        try:
            targets = generate(engine, book, title, author, out, a)
            results[engine] = {"status": "ok", "files": [{"file": str(t), "bytes": t.stat().st_size} for t in targets]}
            log(f"OK {engine}: {len(targets)} plików")
        except Exception as exc:
            failures += 1
            results[engine] = {"status": "failed", "error": error_text(exc)}
            log(f"BŁĄD {engine}: {error_text(exc)}")
    (out / (slug(title) + ("-sample" if a.sample_chars else "") + "-summary.json")).write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    log("Podsumowanie: " + ", ".join(f"{engine}={entry['status']}" for engine, entry in results.items()))
    return 1 if failures or not any(v["status"] == "ok" for v in results.values()) else 0


if __name__ == "__main__":
    sys.exit(main())
