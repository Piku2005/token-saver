FROM python:3.13-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY tokensaver ./tokensaver
ENV TOKENSAVER_DB=/data/tokensaver.db PORT=8787 TOKENSAVER_HOST=0.0.0.0
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8787/health')"
CMD ["python", "-m", "tokensaver"]
