ARG XAGENT_RUNTIME_IMAGE
FROM ${XAGENT_RUNTIME_IMAGE}
COPY server.py /opt/agentloop-mcp/server.py
ENV PYTHONDONTWRITEBYTECODE=1
ENTRYPOINT ["python", "/opt/agentloop-mcp/server.py"]
