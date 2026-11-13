FROM ghcr.io/puppeteer/puppeteer:22.10.0

USER root
WORKDIR /app

COPY package.json ./
RUN chown -R pptruser:pptruser /app

USER pptruser
RUN npm install && npx puppeteer browsers install chrome

COPY --chown=pptruser:pptruser . .

CMD ["npm", "start"]
