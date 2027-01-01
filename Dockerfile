FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOME=/home/user

# Hugging Face Spaces run containers as UID 1000 (non-root)
RUN useradd -m -u 1000 user
USER user
ENV PATH="/home/user/.local/bin:${PATH}"

WORKDIR /home/user/app

COPY --chown=user:user requirements.txt ./
RUN pip install --no-cache-dir --user -r requirements.txt

# Copy only the runtime application files into the container
COPY --chown=user:user server.py astar.py graph_loader.py index.html styles.css app.js manifest.webmanifest sw.js ./
COPY --chown=user:user data/ ./data/
COPY --chown=user:user docs/ ./docs/

RUN mkdir -p /home/user/app/data_cache

EXPOSE 7860

CMD ["uvicorn", "server:app", "--host", "0.0.0.0", "--port", "7860"]
