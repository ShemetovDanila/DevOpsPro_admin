# Админский репозиторий для поднятия окружения

Репозиторий содержит инфраструктурные конфигурации, шаблоны и инструкции для развёртывания рабочего окружения проекта **MiniMarket** на чистой виртуальной машине (**Ubuntu 26.04**, Proxmox).  
Хранится отдельно от репозитория с кодом приложения (`app-repo`), чтобы инфраструктуру можно было восстановить и поднять независимо от локального GitLab.

## Структура репозитория на данный момент

```text
infra-repo/
├── README.md            # Инструкция по развёртыванию окружения
├── docker-compose.yml   # Описание сервисов (GitLab, Docmost, GitLab Runner)
├── .gitlab-ci.yml
└── k8s/
```

---

## Шаги для развёртывания всего окружения на новой машине

### 0. Подключение к ВМ по SSH

На своём локальном компьютере подключитесь к виртуальной машине по её IP-адресу. **Замените `<ПОЛЬЗОВАТЕЛЬ_ВМ>` и `<IP_ВМ>`** на ваши реальные данные (например, `root` и `192.168.1.50`).

```bash
ssh <ПОЛЬЗОВАТЕЛЬ_ВМ>@<IP_ВМ>
```

Введите пароль пользователя, когда система его запросит.

### 1. Создание пользователя `builder` и задание пароля

Создаём единого пользователя, от имени которого будут выполняться все действия по развёртыванию и запуску сервисов, и сразу задаём ему пароль.

```bash
sudo useradd -m -s /bin/bash builder
sudo passwd builder
sudo usermod -aG sudo builder
echo "builder ALL=(ALL) NOPASSWD:ALL" | sudo tee /etc/sudoers.d/builder
sudo chmod 0440 /etc/sudoers.d/builder
```

*(Команда `sudo passwd builder` попросит ввести и подтвердить новый пароль — символы при вводе не отображаются, это нормально.)*

Переключитесь на пользователя `builder`:

```bash
sudo -i -u builder
```

### 2. Установка Git, Docker и Docker Compose (Ubuntu 26.04)

В **Ubuntu 26.04** Docker и Compose доступны прямо из штатных репозиториев системы, поэтому ставим их одной командой без подключения сторонних источников.

```bash
sudo apt-get update
sudo apt-get install -y git docker.io docker-compose-v2 curl
sudo systemctl enable --now docker
sudo usermod -aG docker builder
newgrp docker
```

Проверка:

```bash
git --version && docker --version && docker compose version
```

### 3. Настройка доверия Docker к Harbor (insecure registry)

Harbor будет доступен по HTTP на `192.168.91.202:8081`. Docker-демон без настройки откажется с ним работать (`http: server gave HTTP response to HTTPS client`).  
Эту настройку делаем **до запуска Minikube и Docker Compose**, потому что перезапуск Docker-демона останавливает все контейнеры.

Проверьте, существует ли `/etc/docker/daemon.json`:

```bash
cat /etc/docker/daemon.json 2>/dev/null || true
```

Если файла нет — создайте. Если файл уже есть — **добавьте** ключ `insecure-registries` в существующий JSON, не затирая остальные параметры. IP подставьте реальный IP хоста, без `http://`:

```bash
echo '{"insecure-registries":["192.168.91.202:8081"]}' | sudo tee /etc/docker/daemon.json
sudo systemctl restart docker
```

Проверьте, что демон поднялся и доверие активно:

```bash
systemctl is-active docker          # ожидаем: active
docker info | grep -A2 Insecure     # в списке должен быть 192.168.91.202:8081
```

> Пишите IP явно, не через shell-переменную: если переменная объявлена в другой сессии, в файл запишется буквальная строка `"${VM_IP}:8081"`, и Docker упадёт при старте.  
> Если это произошло: `sudo systemctl reset-failed docker.service` после исправления файла, затем `sudo systemctl restart docker`.

### 4. Клонирование infra-repo, создание `.env` и запуск Docker Compose

Стягиваем инфраструктурный репозиторий в рабочую папку пользователя `builder`.  
Замените `<URL_INFRA_REPO>` на реальную ссылку вашего репозитория (например, `https://github.com/ShemetovDanila/DevOpsPro_admin.git`):

```bash
mkdir -p ~/work
cd ~/work
git clone <URL_INFRA_REPO> infra-repo
cd infra-repo
```

#### 4.1. Важно перед первым запуском Compose

Если в `docker-compose.yml` у сервиса `gitlab-runner` остались монтирования `/home/builder/.kube` и `/home/builder/.minikube`, **удалите их**: kubeconfig теперь передаётся в CI через переменную `KUBE_CONFIG`, а эти каталоги в job-контейнерах не используются.  
Если оставить монтирования, Docker создаст каталоги от `root`, и `minikube start` позже упадёт с `HOST_HOME_PERMISSION: permission denied`.  
Если менять compose нельзя — выполните до `docker compose up -d`:

```bash
mkdir -p ~/.kube ~/.minikube
```

#### 4.2. Создание `.env`

Docker Compose автоматически читает файл `.env` из директории запуска и подставляет значения в `docker-compose.yml`. Создаём его **до** запуска compose:

```bash
cd ~/work/infra-repo

cat > .env <<'EOF'
COMPOSE_PROJECT_NAME=minimarket_infra
TZ=Asia/Krasnoyarsk

GITLAB_HOSTNAME=192.168.91.202
GITLAB_HTTP_PORT=8080
GITLAB_HTTPS_PORT=8443
GITLAB_SSH_PORT=2222
GITLAB_ROOT_PASSWORD=<GITLABPASSWORD>

DOCMOST_HOSTNAME=192.168.91.202
DOCMOST_PORT=3000
DOCMOST_APP_SECRET=<СГЕНЕРИРУЙ_КЛЮЧ>
DOCMOST_DB_PASSWORD=<ПАРОЛЬ_БД_DOCMOST>
EOF
```

Замените все `<PASSWORD>` на реальный пароль (придумайте свой, не менее 8 символов).

Сгенерировать `DOCMOST_APP_SECRET` (нужна случайная строка минимум 32 символа) можно прямо на ВМ:

```bash
openssl rand -hex 32
```

Проверяем, что файл записался корректно:

```bash
cat .env
```

> **Не коммитьте этот файл.** Файл содержит пароль и служебные значения, которые зависят от машины. Добавьте `.env` в `.gitignore` (если его там ещё нет) и храните локально; для коллег — отдельный шаблон `.env.example` без секретов.  
> Обратите внимание: строки `EOF` в команде обёрнуты в кавычки — это важно. Без кавычек shell развернёт переменные `<PASSWORD>` и прочие `$...` ещё до записи файла, и содержимое будет испорчено.

#### 4.3. Запуск окружения

```bash
docker compose up -d
```

> Первый запуск может занять несколько минут: скачиваются образы GitLab и других сервисов. Если уже запущен Harbor и поднят minikube — они продолжат работать параллельно, compose затрагивает только свои контейнеры с префиксом `minimarket_infra`.

#### 4.4. Проверка

```bash
docker compose ps                    # все сервисы в статусе Up (healthy)
docker compose logs --tail=30 gitlab # в конце — признаки успешной инициализации
curl -I http://localhost:8080        # 200 или 302 — веб-интерфейс GitLab отвечает
```

Дополнительно проверьте, что окружение поднялось под правильным проектом и создана нужная docker-сеть:

```bash
docker ps --format '{{.Names}}\t{{.Status}}' | sort
docker network ls | grep minimarket_infra_infra_net
```

В списке должны быть контейнеры `minimarket_infra-*` (GitLab и сопутствующие сервисы), а также должна существовать сеть `minimarket_infra_infra_net`. Она создаётся автоматически из `COMPOSE_PROJECT_NAME=minimarket_infra` + сеть `infra_net` в `docker-compose.yml`.  
Именно в этой сети будут работать job-контейнеры раннера и контейнер Minikube.

**Критерий готовности:** `docker compose ps` показывает все сервисы `Up`, веб-интерфейс GitLab открывается на `http://192.168.91.202:8080`, вход под `root` с паролем из `GITLAB_ROOT_PASSWORD` проходит успешно, сеть `minimarket_infra_infra_net` существует.

#### 4.5. Известные проблемы

**1) GitLab в статусе `Restarting` или `starting` несколько минут.**  
Норма: GitLab инициализируется 2–5 минут после старта (миграции БД, создание ключей). Смотрите прогресс: `docker compose logs -f gitlab` и ждите строки о готовности.

**2) Порт 8080 занят.**  
В GitLab и Harbor порты разные (8080 и 8081), но проверьте, что на хосте ничто другое не слушает 8080: `sudo ss -tlnp | grep 8080`. Если конфликт — поменяйте `GITLAB_HTTP_PORT` в `.env` и перезапустите `docker compose up -d`.

**3) Переменные из `.env` не подхватились.**  
Файл должен называться ровно `.env` (не `env`, не `.env.txt`) и лежать в той же директории, откуда выполняется `docker compose up -d`. Проверить подстановку: `docker compose config | grep GITLAB`.

**4) Сеть `minimarket_infra_infra_net` не появилась.**  
Проверьте `COMPOSE_PROJECT_NAME` в `.env` и имя сети в `docker-compose.yml` (должно быть `infra_net`). После исправления выполните `docker compose down && docker compose up -d`.

### 5. Установка и запуск Minikube и kubectl

Устанавливаем `kubectl` и `Minikube`, запускаем однонодовый кластер на Kubernetes с CNI Flannel **в сети `minimarket_infra_infra_net`** и проверяем готовность.

#### 5.1. Установка kubectl

```bash
sudo snap install kubectl --classic
kubectl version --client
```

> Kubernetes поддерживает разницу в ±1 minor-версию между клиентом и сервером, поэтому несовпадение версий kubectl и ноды допустимо.

#### 5.2. Установка Minikube

```bash
curl -LO https://github.com/kubernetes/minikube/releases/latest/download/minikube-linux-amd64
sudo install minikube-linux-amd64 /usr/local/bin/minikube
rm minikube-linux-amd64
minikube version   # ожидаем: v1.39.0 или новее
```

#### 5.3. Проверка доступа к реестрам образов

```bash
curl -I --max-time 10 https://registry.k8s.io/v2/        # 401 — норма, реестр требует авторизацию
curl -I --max-time 10 https://registry-1.docker.io/v2/   # 401 — норма
```

> Если реестры не отвечают — проверить выход в интернет и DNS (`/etc/resolv.conf`): без них `minikube start` не сможет скачать системные образы.

#### 5.4. Запуск кластера

Сеть `minimarket_infra_infra_net` уже создана на шаге 4.3. Запускаем Minikube в ней и сразу разрешаем pull из HTTP-Harbor:

```bash
minikube start \
  --driver=docker \
  --network=minimarket_infra_infra_net \
  --kubernetes-version=v1.35.0 \
  --cni=flannel \
  --insecure-registry="192.168.91.202:8081"
```

> `--network=minimarket_infra_infra_net` нужен, чтобы job-контейнеры раннера (они работают в этой же сети) могли достучаться до API-сервера Minikube, а kubeconfig содержал достижимый IP из infra-сети, а не `127.0.0.1`/адрес из дефолтной сети `minikube`.  
> `--insecure-registry="192.168.91.202:8081"` нужен, чтобы containerd внутри Minikube мог тянуть образы из Harbor по HTTP. Без этого поды получат `ImagePullBackOff` с ошибкой `http: server gave HTTP response to HTTPS client`.  
> Flannel выбран вместо дефолтного kindnet: в манифестах Minikube образ kindnetd ссылается на реестр `registry.k8s.io`, где нужного тега может не быть (образ публикуется в Docker Hub как `kindest/kindnetd`), что приводит к `ImagePullBackOff` и статусу узла `NotReady`.  
> Если в сети требуется явный DNS для docker (в нашей сети — `192.168.100.11` и `192.168.100.12`), добавьте к команде:  
> `--docker-opt="dns=192.168.100.11" --docker-opt="dns=192.168.100.12"`

Если профиль Minikube уже был создан ранее **без** этих флагов, пересоздайте его:

```bash
minikube delete --all --purge
minikube start \
  --driver=docker \
  --network=minimarket_infra_infra_net \
  --kubernetes-version=v1.35.0 \
  --cni=flannel \
  --insecure-registry="192.168.91.202:8081"
```

#### 5.5. Проверка готовности (сначала подождать 1 минуту)

```bash
minikube status
kubectl get nodes -o wide
kubectl get pods -A
docker inspect minikube --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}'
```

**Критерий готовности:**
- `minikube status`: `host`, `kubelet`, `apiserver` — в состоянии `Running`;
- `kubectl get nodes -o wide`: узел `minikube` — `Ready`;
- `kubectl get pods -A`: все поды в статусе `Running`, в том числе `kube-flannel/kube-flannel-ds-*`, `coredns-*`, `etcd-*`, `kube-apiserver-*`, `kube-proxy-*`, `kube-scheduler-*`, `kube-controller-manager-*`, `storage-provisioner`;
- `docker inspect minikube ...` показывает сеть `minimarket_infra_infra_net`.

Кластер считается не готовым, пока хотя бы один из этих подов не `Running`: узел остаётся `NotReady`, а поды без тольераций висят в `Pending`.

### 6. Установка Harbor (локальный реестр образов)

Поднимаем приватный реестр Harbor на хосте на порту `8081` (HTTP, без TLS). Harbor работает как набор docker-контейнеров на хосте, отдельно от Minikube.  
Доверие Docker к insecure-реестру уже настроено на шаге 3. **Harbor не перезапускает Docker-демон** — `install.sh` использует docker compose, поэтому Minikube после установки Harbor не пострадает.

#### 6.1. Предварительные требования

```bash
docker --version
docker compose version   # нужно >= 2.23.1; если нет — sudo apt install docker-compose-plugin
```

> Рекомендуется 4 ГБ+ свободной RAM и 50 ГБ+ диска под данные реестра.

#### 6.2. Скачивание и распаковка Harbor

Актуальный релиз берём со страницы релизов `goharbor/harbor` на GitHub (на момент написания — v2.15.5):

```bash
mkdir -p ~/opt ~/data/harbor
cd ~/opt
wget https://github.com/goharbor/harbor/releases/download/v2.15.5/harbor-offline-installer-v2.15.5.tgz
tar xzf harbor-offline-installer-v2.15.5.tgz
cd harbor
```

#### 6.3. Конфигурация harbor.yml

```bash
cp harbor.yml.tmpl harbor.yml
```

Откройте `harbor.yml` и обязательно поменяйте параметры:

- `hostname:` — реальный IP-адрес хоста (например, `192.168.91.202`), **без** `http://`, не `localhost` и не `127.0.0.1` — по этому адресу к реестру будут обращаться клиенты;
- `harbor_admin_password:` — собственный пароль вместо дефолтного `Harbor12345` (он общеизвестен);
- `data_volume:` — путь хранения данных, например `/home/builder/data/harbor`;
- блок `http:` — порт `8081`;
- блок `https:` — **закомментируйте целиком**, иначе `prepare` потребует сертификаты, которых нет.

Пример изменённых строк:

```yaml
hostname: 192.168.91.202

http:
  port: 8081

# https:
#   port: 443
#   certificate: /your/certificate/path
#   private_key: /your/private/key/path

harbor_admin_password: <ваш_пароль>

data_volume: /home/builder/data/harbor
```

#### 6.4. Установка

```bash
sudo ./install.sh
```

> Скрипт сам выполняет `prepare` и поднимает все контейнеры через docker compose. Отдельно `./prepare` перед установкой запускать не нужно — он используется при изменении конфигурации уже установленного Harbor.

#### 6.5. Проверка работоспособности

```bash
docker ps --filter "name=harbor"   # все контейнеры harbor-* в статусе Up
curl -I http://localhost:8081      # 200 или 302 — веб-интерфейс отвечает
```

Главная проверка — логин Docker в реестр (именно она показывает, что доверие к insecure-реестру работает; без `http://`):

```bash
docker login 192.168.91.202:8081 -u admin   # пароль — из harbor_admin_password
```

Проверяем полный цикл push:

```bash
docker pull busybox:latest
docker tag busybox:latest 192.168.91.202:8081/library/busybox:test
docker push 192.168.91.202:8081/library/busybox:test
```

> Перед первым push создайте в веб-интерфейсе Harbor проект `library`.  
> Также **заранее создайте проект `minimarket`** — именно в него CI будет пушить образы `backend` и `frontend`:
> `192.168.91.202:8081/minimarket/backend:<tag>` и `192.168.91.202:8081/minimarket/frontend:<tag>`.  
> Для лабораторной проще сделать проект `minimarket` публичным. Если он приватный — в k8s-манифестах понадобится `imagePullSecret` типа `docker-registry` и ссылка на него в Deployment'ах backend/frontend.

Проверьте, что Minikube может достучаться до Harbor:

```bash
minikube ssh -- curl -I http://192.168.91.202:8081
```

**Критерий готовности:** все контейнеры `harbor-*` в статусе `Up`, `docker login` проходит без ошибок TLS, тестовый образ успешно пушится в реестр, проекты `library` и `minimarket` созданы, minikube-кластер остаётся в `Running` / `Ready`.

#### 6.6. Известные проблемы

**1) `http: server gave HTTP response to HTTPS client` при push/login.**  
Docker не добавлен в `insecure-registries` или рестарт демона не выполнен. Проверьте `/etc/docker/daemon.json` (IP без `http://`, валидный JSON) и перезапустите Docker.

**2) Docker не стартует после правки `daemon.json` (`Start request repeated too quickly`).**  
Скорее всего, в файл попала буквальная переменная (`"${VM_IP}:8081"`) или сломан JSON. Исправьте файл, затем:

```bash
sudo systemctl reset-failed docker.service
sudo systemctl restart docker
```

**3) После перезапуска Docker часть контейнеров Harbor не поднимается.**  
Известная особенность Harbor: рестарт демона останавливает контейнеры, и не все корректно стартуют обратно. Лечение — перезапустить стек целиком:

```bash
cd ~/opt/harbor/harbor
docker compose down
docker compose up -d
```

**4) Minikube в статусе `Stopped` после рестарта Docker.**  
Нормальное поведение: контейнер получает SIGKILL, состояние сохранено. Лечение: `minikube start` — кластер восстановится из профиля. После этого kubeconfig может потребоваться перегенерировать (см. шаг 8.4).

**5) `prepare` падает на отсутствии сертификатов.**  
Не закомментирован блок `https:` в `harbor.yml` — закомментируйте его целиком.

### 7. Регистрация GitLab Runner и настройка CI/CD

Контейнер `minimarket-gitlab-runner` уже запущен на шаге 4.3 и подключён к сети `minimarket_infra_infra_net`. Остаётся зарегистрировать его в GitLab.  
Перед регистрацией убедитесь, что GitLab уже healthy (`docker compose ps` / `curl -I http://localhost:8080`).

1. **Получить токен регистрации в GitLab:**

   * Откройте `http://192.168.91.202:8080` под `root`.
   * Перейдите в **Admin Area → CI/CD → Runners → New instance runner** (либо в настройки конкретного проекта/группы, если раннер нужен только ему).
   * Скопируйте токен вида `glrt-...`.

2. **Зарегистрировать раннер внутри уже работающего контейнера:**

   Замените `<GLRT_TOKEN>` на скопированный токен.

   ```bash
   docker exec -it minimarket-gitlab-runner gitlab-runner register \
     --url http://gitlab \
     --token <GLRT_TOKEN> \
     --executor docker \
     --docker-image docker:27-cli \
     --docker-network-mode minimarket_infra_infra_net \
     --docker-volumes /var/run/docker.sock:/var/run/docker.sock
   ```

   > `--url http://gitlab` работает, потому что контейнер раннера находится в сети `minimarket_infra_infra_net`, где сервис GitLab доступен по имени `gitlab` и порту 80.  
   > Альтернативный вариант с хоста: `--url http://192.168.91.202:8080`.  
   > `--docker-volumes /var/run/docker.sock:/var/run/docker.sock` обязателен: том из `docker-compose.yml` монтируется только в сам контейнер раннера, а job-контейнеры его не наследуют. Без этого `build_and_push` упадёт с `Cannot connect to the Docker daemon`.  
   > `--docker-network-mode minimarket_infra_infra_net` обязателен, чтобы job-контейнеры оказались в одной сети с Minikube и Harbor.

   *(Если в GitLab запрашиваются теги или имя — укажите понятные значения, например `infra` / `docker`.)*

3. **Проверить связь с GitLab:**

   ```bash
   docker exec minimarket-gitlab-runner gitlab-runner verify
   ```

   Если раннер не появился в статусе `Online` — перезапустите контейнер раннера:

   ```bash
   docker restart minimarket-gitlab-runner
   ```

4. **Переменные для Harbor и приложения задаются в шаге 8.4** (в проекте `app-repo`).

**Критерий готовности:** `gitlab-runner verify` проходит без ошибок, а в интерфейсе GitLab раннер отображается со статусом `Online`.

### 8. Перенос пайплайна и манифестов в `app-repo` и настройка CI/CD Variables

После регистрации раннера переносим стартовый `.gitlab-ci.yml` и манифесты `k8s/` из `infra-repo` в рабочий репозиторий приложения (`app-repo`), чтобы разработчик мог быстро выкатить первый контур в Minikube.

1. **Клонировать рабочий репозиторий (если ещё не склонирован):**

   ```bash
   cd ~/work
   git clone <URL_APP_REPO> app-repo
   ```

2. **Скопировать пайплайн и директорию `k8s/` из `infra-repo`:**

   ```bash
   cp ~/work/infra-repo/.gitlab-ci.yml ~/work/app-repo/.gitlab-ci.yml
   cp -r ~/work/infra-repo/k8s ~/work/app-repo/
   ```

3. **Создать файл переменных окружения `.env` для локальной разработки:**

   Файл хранит значения, которые приложение читает при локальном запуске. Он не коммитится — в пайплайн секреты попадают через CI/CD Variables (п. 4).

   ```bash
   cd ~/work/app-repo

   cat > .env <<'EOF'
   # --- Приложение FastAPI (локальный запуск) ---
   APP_ENV=dev
   LOG_LEVEL=INFO
   DATABASE_URL=postgresql://minimarket:<POSTGRES_PASSWORD>@localhost:5432/minimarket
   SECRET_KEY=<СГЕНЕРИРУЙ_КЛЮЧ>
   EOF
   ```

   Замените `<POSTGRES_PASSWORD>` на пароль БД (тот же, что пойдёт в CI/CD Variables и k8s-секрет), `<СГЕНЕРИРУЙ_КЛЮЧ>` — на случайную строку:

   ```bash
   openssl rand -hex 32
   ```

   Убедитесь, что `.env` добавлен в `.gitignore`:

   ```bash
   grep -qx ".env" .gitignore || echo ".env" >> .gitignore
   ```

   > **Не коммитьте `.env`** — файл содержит пароли. Для коллег храните в репозитории шаблон `.env.example` без секретов. Обратите внимание: строки `EOF` обёрнуты в кавычки — без них shell развернёт `$...` ещё до записи файла, и содержимое будет испорчено.

   > В локальном файле адрес БД — `localhost:5432` (приложение запускается на хосте). В кластере backend получает `DATABASE_URL` из секрета `minimarket-secrets`, где сервис доступен по имени `postgres` — поэтому в CI/CD Variables строка указывается с `postgres`, а не с `localhost`.

4. **Заполнить GitLab CI/CD Variables:**

   В проекте `app-repo` откройте **Settings → CI/CD → Variables → Add variable** и добавьте переменные:

   | Ключ | Назначение | Type | Masked | Protected |
   | --- | --- | --- | --- | --- |
   | `HARBOR_USER` | Пользователь реестра Harbor (`admin`) | Variable | Нет | Да |
   | `HARBOR_PASSWORD` | Пароль от Harbor | Variable | Да | Да |
   | `POSTGRES_PASSWORD` | Пароль пользователя БД для `k8s/postgres.yaml` | Variable | Да | Да |
   | `DATABASE_URL` | Строка подключения FastAPI к сервису `postgres` | Variable | Да | Да |
   | `SECRET_KEY` | Ключ для JWT-токенов приложения | Variable | Да | Да |
   | `KUBE_CONFIG` | kubeconfig кластера Minikube для джобы деплоя | **File** | Нет | Нет |

   Значения:

   - `HARBOR_USER` — `admin`; `HARBOR_PASSWORD` — пароль из `harbor_admin_password` (шаг 6.3);
   - `POSTGRES_PASSWORD` — придумайте свой пароль (минимум 8 символов);
   - `DATABASE_URL` — соберите из манифеста `k8s/postgres.yaml`:  
     `postgresql://minimarket:<POSTGRES_PASSWORD>@postgres:5432/minimarket`  
     (пользователь и БД заданы в Deployment как `minimarket`, Service — `postgres`);
   - `SECRET_KEY` — сгенерируйте на ВМ: `openssl rand -hex 32`;
   - `KUBE_CONFIG` — содержимое «плоского» kubeconfig кластера. **Тип переменной обязательно `File`.**

   Для каждой переменной заполните поля:

   - **Key** — название из таблицы;
   - **Value** — значение из списка выше;
   - **Type** — `Variable` / для `KUBE_CONFIG` — `File`;
   - **Protect variable** — включить: переменная доступна только в джобах на защищённых ветках;
   - **Mask variable** — включить для всех, **кроме** `HARBOR_USER`: маскирование требует значения длиной от 8 символов, короткое `admin` GitLab не примет.

   > **Про Protected-переменные.** По умолчанию защищена только ветка `main`. Если джобы падают с пустыми переменными — проверьте, что рабочая ветка добавлена в **Settings → Repository → Protected branches**, либо ведите работу из `main`.

   > **Как переменные попадают в кластер.** Манифесты `k8s/` не содержат секретов в явном виде: пароли берутся из k8s-секрета `minimarket-secrets` (`k8s/postgres.yaml` — ключ `POSTGRES_PASSWORD`, backend — `DATABASE_URL` и `SECRET_KEY`). Секрет создаётся джобой деплоя из CI/CD-переменных в момент выката, поэтому значения не коммитятся и в логах джоб показываются как `[MASKED]`.

   **Важно про `KUBE_CONFIG`.** Не используйте `kubectl config view --minify --raw` без `--flatten`: в таком kubeconfig останутся абсолютные пути `/home/builder/.minikube/...`, которых нет в job-контейнере. Это приводит к ошибке:

   ```text
   unable to read client-cert /home/builder/.minikube/profiles/minikube/client.crt ... no such file or directory
   ```

   Правильная генерация «плоского» kubeconfig — с вшитыми base64-сертификатами:

   ```bash
   kubectl config view --flatten --minify --raw > /tmp/kubeconfig-embedded
   ```

   Проверки перед заливкой в GitLab:

   ```bash
   kubectl config current-context
   # ожидаем: minikube

   grep -E "certificate-authority:|client-certificate:|client-key:" /tmp/kubeconfig-embedded
   # ожидается пустой вывод — ссылок на файлы быть не должно

   grep -E "certificate-authority-data:|client-certificate-data:|client-key-data:" /tmp/kubeconfig-embedded
   # ожидается 3 строки

   grep server: /tmp/kubeconfig-embedded
   # ожидается IP из infra-сети, например https://172.18.0.x:8443, а не 127.0.0.1
   ```

   Затем вставьте содержимое `/tmp/kubeconfig-embedded` в переменную `KUBE_CONFIG` типа **File**.  
   После любого пересоздания Minikube (`minikube delete`, смена сети, пересоздание профиля) `KUBE_CONFIG` нужно перегенерировать и обновить в GitLab.

   > Если Harbor-проект `minimarket` приватный, а не публичный — в манифестах `k8s/backend.yaml` и `k8s/frontend.yaml` нужен `imagePullSecrets` и k8s-секрет типа `docker-registry`. Для лабораторной проще сделать проект `minimarket` публичным в Harbor.

5. **Зафиксировать изменения в `app-repo`:**

   ```bash
   cd ~/work/app-repo
   git status
   git add .gitlab-ci.yml k8s/ .gitignore
   git commit -m "chore: add initial CI pipeline and k8s manifests"
   git push -u origin main
   ```

**Критерий готовности:** в `app-repo` есть `.gitlab-ci.yml`, `k8s/` и локальный `.env` (не закоммичен), в GitLab заданы все **6** переменных, `KUBE_CONFIG` имеет тип `File`, проект `minimarket` в Harbor существует, первый пайплайн собирает/пушит образы в Harbor и позволяет вручную запустить `deploy_minikube`.

---

## Частые проблемы при первом деплое

**1) `unable to read client-cert /home/builder/.minikube/...`**  
`KUBE_CONFIG` имеет тип `Variable`, а не `File`, либо kubeconfig сгенерирован без `--flatten`. Пересоберите:

```bash
kubectl config view --flatten --minify --raw > /tmp/kubeconfig-embedded
```

и обновите File-переменную `KUBE_CONFIG` в GitLab.

**2) `The connection to the server ... was refused` / таймаут в `deploy_minikube`**  
Minikube не запущен, либо запущен не в сети `minimarket_infra_infra_net`, либо `server:` в kubeconfig указывает на недоступный IP. Проверьте:

```bash
minikube status
docker inspect minikube --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}'
grep server: /tmp/kubeconfig-embedded
```

**3) `Cannot connect to the Docker daemon` в `build_and_push`**  
Job-контейнерам не проброшен `/var/run/docker.sock`. Проверьте `config.toml` раннера (`/etc/gitlab-runner/config.toml` внутри `minimarket-gitlab-runner`) — в `[runners.docker]` должно быть:

```toml
volumes = ["/var/run/docker.sock:/var/run/docker.sock", "/cache"]
```

Если регистрировали раннер командой из шага 7 — флаг `--docker-volumes` уже это задаёт. После правки `config.toml` перезапустите контейнер раннера.

**4) `ImagePullBackOff` при pull образов из Harbor**  
Причины: Minikube запущен без `--insecure-registry="192.168.91.202:8081"`, либо проект `minimarket` в Harbor не создан, либо он приватный и в Deployment нет `imagePullSecrets`. Проверьте:

```bash
minikube ssh -- curl -I http://192.168.91.202:8081
```

и наличие проектов `library` и `minimarket` в веб-интерфейсе Harbor.