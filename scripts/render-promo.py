#!/usr/bin/env python3
"""Render web/dist/promo.html to a 1080x1920 MP4 loop and a still PNG.

Needs: bun (cd web && bun run build), ffmpeg, python playwright and a Chrome/Chromium binary.
Usage: scripts/render-promo.py [--fps 60] [--out docs/promo/galaxyagents-promo.mp4] [--chrome PATH]
"""
import argparse
import glob
import os
import shutil
import subprocess
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
LOOP_SECONDS = 12
WIDTH, HEIGHT, SCALE = 360, 640, 3


def find_chrome() -> str | None:
    for name in ("chromium", "chromium-browser", "google-chrome-stable"):
        path = shutil.which(name)
        if path:
            return path
    found = sorted(glob.glob("/opt/.devin/chrome/chrome/linux-*/chrome-linux64/chrome"))
    return found[-1] if found else None


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--fps", type=int, default=60)
    parser.add_argument("--out", default=str(ROOT / "docs/promo/galaxyagents-promo.mp4"))
    parser.add_argument("--still-at", type=float, default=6.0, help="seconds into the loop for the PNG")
    parser.add_argument("--chrome", default=os.environ.get("CHROME") or find_chrome())
    args = parser.parse_args()

    page_path = ROOT / "web/dist/promo.html"
    if not page_path.exists():
        sys.exit("web/dist/promo.html missing: run `cd web && bun run build` first")
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    still = out.with_suffix(".png")
    frames = LOOP_SECONDS * args.fps

    ffmpeg = subprocess.Popen(
        ["ffmpeg", "-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", str(args.fps), "-i", "-",
         "-c:v", "libx264", "-preset", "slow", "-crf", "14", "-tune", "animation", "-pix_fmt", "yuv420p",
         "-r", str(args.fps), "-movflags", "+faststart", str(out)],
        stdin=subprocess.PIPE,
    )
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=args.chrome,
            args=["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--font-render-hinting=none"],
        )
        page = browser.new_page(viewport={"width": WIDTH, "height": HEIGHT}, device_scale_factor=SCALE)
        page.goto(page_path.as_uri() + "?render")
        page.wait_for_function("window.promoFrame !== undefined")
        page.evaluate("document.fonts.ready")
        for i in range(frames):
            page.evaluate("t => window.promoFrame(t)", i / args.fps)
            ffmpeg.stdin.write(page.screenshot(type="png"))
            if i % args.fps == 0:
                print(f"{i // args.fps}s / {LOOP_SECONDS}s", flush=True)
        page.evaluate("t => window.promoFrame(t)", args.still_at)
        page.screenshot(path=str(still), type="png")
        browser.close()
    ffmpeg.stdin.close()
    if ffmpeg.wait() != 0:
        sys.exit("ffmpeg failed")
    print(out)
    print(still)


if __name__ == "__main__":
    main()
