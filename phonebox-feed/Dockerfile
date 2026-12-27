FROM python:3.13-alpine
RUN apk add --no-cache tzdata \
 && adduser -D -H -u 10001 feed \
 && install -d -o feed -g feed -m 700 /data
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 DATA_DIR=/data
COPY feed.py /app/feed.py
USER feed
VOLUME /data
HEALTHCHECK --interval=60s --timeout=10s --start-period=20s CMD ["python", "/app/feed.py", "--health"]
CMD ["python", "/app/feed.py"]
