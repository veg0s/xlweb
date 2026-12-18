ARG BASE_IMAGE=ubuntu:22.04
FROM ${BASE_IMAGE}

LABEL org.opencontainers.image.title="xlweb" \
      org.opencontainers.image.description="Headless Xunlei download kernel with a qBittorrent-compatible Web API and WebUI" \
      org.opencontainers.image.source="https://github.com/veg0s/xlweb" \
      org.opencontainers.image.licenses="MIT"

ENV DEBIAN_FRONTEND=noninteractive \
    XL_QB_KERNEL_HOME=/opt/xunlei/files \
    XL_QB_CONFIG=/data/config.json \
    DATA_DIR=/data \
    DOWNLOAD_DIR=/downloads \
    PUID=1000 \
    PGID=1000 \
    HOST=0.0.0.0 \
    PORT=8080

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        python3 \
        gosu \
        passwd \
        libgtk2.0-0 \
        libgconf-2-4 \
        libnss3 \
        libnspr4 \
        libasound2 \
        libdbus-glib-1-2 \
        libgbm1 \
        libxkbcommon-x11-0 \
        libxss1 \
        libxtst6 \
        libdrm2 \
        libcups2 \
        libatk1.0-0 \
        libpango-1.0-0 \
        libcairo2 \
        libgdk-pixbuf-2.0-0 \
        libx11-6 \
        libx11-xcb1 \
        libxext6 \
        libxfixes3 \
        libxrandr2 \
        libxcomposite1 \
        libxdamage1 \
        libxi6 \
        libxcursor1 \
        libxrender1 \
        libxinerama1 \
        libxcb1 \
        libxcb-render0 \
        libxcb-shm0 \
        libxcb-shape0 \
        libxcb-xfixes0 \
        libxcb-present0 \
        libxcb-sync1 \
        libxcb-glx0 \
        libxcb-dri2-0 \
        libxcb-dri3-0 \
        libxcb-randr0 \
        libxcb-xkb1 \
        libfontconfig1 \
        libfreetype6 \
        libpng16-16 \
        libharfbuzz0b \
        libpixman-1-0 \
        dpkg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json config.example.json ./
COPY src ./src
COPY webui ./webui
COPY deploy/run-server.sh ./deploy/run-server.sh
COPY docker/entrypoint.sh /usr/local/bin/xlweb

RUN chmod +x /app/deploy/run-server.sh /usr/local/bin/xlweb

VOLUME ["/data", "/downloads"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD python3 -c "import os,urllib.request; urllib.request.urlopen('http://127.0.0.1:'+os.environ.get('PORT','8080')+'/', timeout=3)" || exit 1

ENTRYPOINT ["/usr/local/bin/xlweb"]
CMD []
