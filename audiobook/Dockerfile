# syntax=docker/dockerfile:1
# Default image: Edge TTS, Azure Speech, Gemini, Piper (CPU)
FROM python:3.11-slim-bookworm AS base
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 \
    HF_HOME=/out/.models/huggingface XDG_CACHE_HOME=/out/.models/cache
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg pandoc ca-certificates libsndfile1 espeak-ng \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt ./
RUN python -m pip install --upgrade pip && python -m pip install -r requirements.txt
COPY audiobook.py ./
ENTRYPOINT ["python", "/app/audiobook.py"]
CMD ["--engines", "all"]

# Optional heavy x86_64 image for Polish Chatterbox Multilingual V3.
# Build with: podman build --target chatterbox -t audiobook-chatterbox .
FROM base AS chatterbox
RUN python -m pip install chatterbox-tts

# Lightweight default image, explicitly selected if desired with --target core.
FROM base AS core
