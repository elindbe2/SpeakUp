FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production

# Build with --build-arg KOKORO=1 to include the open-source Kokoro voices
# (adds ~550 MB to the image and needs ~1.5 GB of RAM at runtime).
ARG KOKORO=0
ENV ENABLE_KOKORO=${KOKORO}

COPY package.json package-lock.json ./
RUN if [ "$KOKORO" = "1" ]; then npm ci; else npm ci --omit=optional; fi && npm cache clean --force
COPY server ./server
COPY public ./public

# Download the Kokoro model at build time so the container starts ready.
RUN if [ "$KOKORO" = "1" ]; then node -e "import('kokoro-js').then(m => m.KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', { dtype: 'fp32', device: 'cpu' })).then(() => console.log('model cached'))"; fi

EXPOSE 3000
USER node
CMD ["node", "server/index.js"]
