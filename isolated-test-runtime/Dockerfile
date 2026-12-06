FROM mcr.microsoft.com/playwright:v1.64.1-noble@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f

WORKDIR /opt/skill-graph
RUN npm install --ignore-scripts --omit=dev --no-audit --no-fund --save-exact playwright@1.64.1
COPY entry.cjs ./entry.cjs

USER pwuser
ENTRYPOINT ["node", "/opt/skill-graph/entry.cjs"]
