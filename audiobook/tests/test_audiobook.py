import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import audiobook as a


class ChapterTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.out = Path(self.tmp.name)
        self.args = argparse.Namespace(ms_voice="pl-PL-MarekNeural", ms_rate="-5%",
            chunk_chars=1500, sample_chars=0, pause=.35, max_mb=49, cache_only=True,
            edge_delay=0, retries=1)
        self.book = [("01-przedmowa.md", ["Przedmowa", "Treść."]),
                     ("02-rozdzial.md", ["Rozdział I", "Dalsza treść."])]
        self.title = "Charles Simeon"

    def seed_cache(self, count=2):
        work = self.out / ".parts" / "charles-simeon-edge"
        work.mkdir(parents=True)
        s = a.Synthesizer("edge", self.args, self.out)
        for i, (_, paras) in enumerate(self.book[:count], 1):
            text = a.chunks_from_paragraphs(paras, 1500)[0]
            digest = hashlib.sha256(json.dumps([s.config, text, .35], ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:16]
            target = work / f"{i:03d}_001_{digest}.mp3"
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
                            "-ar", "24000", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "80k", str(target)], check=True)

    def test_old_cache_without_synthesis_and_tags(self):
        self.seed_cache()
        with (patch.object(a.Synthesizer, "prepare", side_effect=AssertionError("network")),
              patch.object(a.Synthesizer, "synthesize", side_effect=AssertionError("network"))):
            paths = a.generate("edge", self.book, self.title, "Author", self.out, self.args)
        self.assertEqual([p.name for p in paths], ["001-chapter-01-przedmowa.mp3", "002-chapter-02-rozdzial.mp3"])
        for i, p in enumerate(paths, 1):
            meta = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-show_format", "-of", "json", str(p)]))
            self.assertEqual(meta["format"]["tags"]["track"], str(i))
            self.assertEqual(meta["format"]["tags"]["album"], self.title)
            self.assertLess(p.stat().st_size, 49_000_000)

    def test_cache_missing_does_not_call_service(self):
        self.seed_cache(1)
        with patch.object(a.Synthesizer, "prepare", side_effect=AssertionError("network")):
            with self.assertRaisesRegex(RuntimeError, "Brak fragmentu cache"):
                a.generate("edge", self.book, self.title, "", self.out, self.args)
        self.assertTrue((self.out / "charles-simeon-edge-chapters" / "001-chapter-01-przedmowa.mp3").exists())

    def test_group_size_and_order(self):
        paths = []
        for i in range(3):
            p = self.out / str(i)
            p.write_bytes(b"x" * 400_000)
            paths.append(p)
        self.assertEqual(a.group_segments(paths, 1_000_000), [paths[:2], paths[2:]])
        with self.assertRaises(RuntimeError):
            a.group_segments(paths, 100_000)


if __name__ == "__main__":
    unittest.main()
