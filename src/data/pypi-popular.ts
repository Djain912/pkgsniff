/**
 * Widely used PyPI projects (normalised names), used to spot lookalike names and to
 * suggest "did you mean" for names that don't exist. Not exhaustive: any project with
 * enough weekly downloads is trusted anyway (Policy.lookalikeTrustedDownloads).
 */
export const PYPI_POPULAR: ReadonlySet<string> = new Set([
  // http, networking, cloud
  'requests', 'urllib3', 'certifi', 'idna', 'charset-normalizer', 'chardet', 'httpx', 'httpcore', 'h11',
  'aiohttp', 'multidict', 'yarl', 'frozenlist', 'aiosignal', 'websockets', 'websocket-client',
  'requests-oauthlib', 'oauthlib', 'requests-toolbelt', 'requests-mock', 'responses', 'paramiko', 'fabric',
  'boto3', 'botocore', 's3transfer', 'awscli', 'aiobotocore', 's3fs', 'fsspec', 'google-cloud-storage',
  'google-cloud-bigquery', 'google-api-core', 'google-auth', 'google-api-python-client', 'googleapis-common-protos',
  'protobuf', 'grpcio', 'grpcio-tools', 'azure-core', 'azure-storage-blob', 'azure-identity', 'docker', 'kubernetes',
  'ansible', 'pika', 'paho-mqtt', 'pyzmq', 'kafka-python', 'confluent-kafka', 'elasticsearch', 'redis', 'pymongo',
  // web frameworks
  'flask', 'werkzeug', 'jinja2', 'markupsafe', 'itsdangerous', 'click', 'django', 'djangorestframework',
  'django-cors-headers', 'channels', 'whitenoise', 'fastapi', 'starlette', 'uvicorn', 'gunicorn', 'asgiref',
  'python-multipart', 'flask-cors', 'flask-sqlalchemy', 'flask-login', 'flask-wtf', 'wtforms', 'graphene',
  'strawberry-graphql', 'python-socketio', 'tornado', 'sanic', 'bottle', 'pyramid',
  // data and science
  'numpy', 'pandas', 'scipy', 'matplotlib', 'seaborn', 'scikit-learn', 'scikit-image', 'statsmodels', 'sympy',
  'networkx', 'pillow', 'opencv-python', 'opencv-python-headless', 'imageio', 'pyarrow', 'polars', 'dask',
  'xarray', 'zarr', 'h5py', 'tables', 'netcdf4', 'numba', 'llvmlite', 'joblib', 'threadpoolctl', 'shapely',
  'geopandas', 'pyproj', 'fiona', 'folium', 'plotly', 'bokeh', 'dash', 'streamlit', 'gradio', 'openpyxl',
  'xlrd', 'xlsxwriter', 'tabulate',
  // machine learning and AI
  'tensorflow', 'keras', 'torch', 'torchvision', 'torchaudio', 'transformers', 'tokenizers', 'datasets',
  'huggingface-hub', 'safetensors', 'accelerate', 'sentencepiece', 'openai', 'anthropic', 'langchain',
  'langchain-core', 'langchain-community', 'llama-index', 'tiktoken', 'nltk', 'spacy', 'gensim', 'xgboost',
  'lightgbm', 'catboost', 'onnx', 'onnxruntime', 'jax', 'jaxlib', 'flax', 'optax', 'mlflow', 'wandb',
  'tensorboard', 'optuna', 'ray', 'pyspark', 'ultralytics', 'mediapipe', 'easyocr', 'pytesseract',
  // databases
  'sqlalchemy', 'alembic', 'psycopg2', 'psycopg2-binary', 'psycopg', 'asyncpg', 'pymysql', 'mysqlclient',
  'sqlmodel', 'peewee', 'mongoengine', 'motor', 'pyodbc', 'oracledb', 'snowflake-connector-python', 'sqlparse',
  // packaging and tooling
  'pip', 'setuptools', 'wheel', 'packaging', 'build', 'twine', 'hatchling', 'flit', 'poetry', 'pipenv', 'uv',
  'virtualenv', 'tox', 'nox', 'pre-commit', 'cython', 'pybind11', 'pyinstaller', 'black', 'flake8', 'pylint',
  'isort', 'mypy', 'ruff', 'autopep8', 'pycodestyle', 'pyflakes', 'bandit', 'pytest', 'pytest-cov',
  'pytest-mock', 'pytest-asyncio', 'pytest-xdist', 'coverage', 'mock', 'hypothesis', 'faker', 'factory-boy',
  'freezegun', 'vcrpy', 'moto', 'sphinx', 'docutils', 'pygments', 'markdown', 'mkdocs', 'mkdocs-material',
  // utilities
  'six', 'python-dateutil', 'pytz', 'tzdata', 'typing-extensions', 'pyyaml', 'attrs', 'jsonschema', 'pydantic',
  'pydantic-core', 'pydantic-settings', 'annotated-types', 'cryptography', 'cffi', 'pycparser', 'pyopenssl',
  'rsa', 'pyasn1', 'pyjwt', 'passlib', 'bcrypt', 'argon2-cffi', 'pynacl', 'pycryptodome', 'keyring', 'tqdm',
  'rich', 'colorama', 'termcolor', 'typer', 'fire', 'docopt', 'argcomplete', 'prompt-toolkit', 'wcwidth',
  'python-dotenv', 'environs', 'loguru', 'structlog', 'sentry-sdk', 'prometheus-client', 'psutil', 'pexpect',
  'invoke', 'toml', 'tomli', 'tomlkit', 'decorator', 'wrapt', 'deprecated', 'cachetools', 'filelock',
  'platformdirs', 'more-itertools', 'toolz', 'msgpack', 'orjson', 'ujson', 'simplejson', 'regex', 'greenlet',
  'gevent', 'eventlet', 'tenacity', 'backoff', 'retrying', 'marshmallow', 'cerberus', 'voluptuous', 'arrow',
  'pendulum', 'dateparser', 'babel', 'humanize', 'emoji', 'beautifulsoup4', 'lxml', 'html5lib', 'soupsieve',
  'selenium', 'playwright', 'scrapy', 'python-docx', 'pypdf', 'pypdf2', 'reportlab', 'qrcode', 'jmespath',
  'jsonpointer', 'jsonpatch', 'pyparsing', 'lark', 'email-validator', 'distro', 'importlib-metadata', 'zipp',
  'importlib-resources', 'exceptiongroup', 'mypy-extensions', 'pathspec', 'watchdog', 'schedule',
  'apscheduler', 'croniter', 'aiofiles', 'uvloop', 'anyio', 'sniffio', 'celery', 'kombu', 'pyserial',
  'pyusb', 'pygame', 'pyqt5', 'pyside6', 'wxpython', 'pywin32', 'pyautogui', 'pynput', 'pyperclip',
  'jupyter', 'notebook', 'jupyterlab', 'ipython', 'ipykernel', 'ipywidgets', 'nbformat', 'nbconvert',
  'apache-airflow', 'prefect', 'dagster', 'luigi', 'dbt-core', 'great-expectations',
]);
