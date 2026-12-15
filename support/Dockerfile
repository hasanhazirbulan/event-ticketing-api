FROM python:3.12-slim
WORKDIR /service/support
COPY support/requirements.txt .
RUN sed '/^pgserver/d; /^pytest/d' requirements.txt | pip install --no-cache-dir -r /dev/stdin
COPY README.md /service/
COPY support/app.py support/indexer.py ./
CMD ["sh","-c","python indexer.py && exec uvicorn app:app --host 0.0.0.0 --port 8000"]
