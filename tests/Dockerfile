FROM python:3.13-slim
WORKDIR /tests
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY integration.py ./
CMD ["python", "-u", "integration.py"]
