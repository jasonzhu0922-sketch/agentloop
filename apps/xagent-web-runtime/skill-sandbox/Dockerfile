FROM python:3.12.8-slim-bookworm

RUN pip install --no-cache-dir \
    python-pptx==1.0.2 Pillow==11.3.0 PyYAML==6.0.2 filelock==3.32.7 \
    jsonpatch==1.48 jsonschema==4.26.0 lxml==6.1.1 reportlab==4.5.1 tinycss2==1.5.1
RUN install -d -m 0750 -o root -g 1000 /skill-ipc
COPY server.py /opt/skill-sandbox/server.py
CMD ["python", "-I", "-B", "/opt/skill-sandbox/server.py", "/skill-ipc/presentation.sock"]
