# Админский репозиторий для поднятия окружения

Репозиторий содержит инфраструктурные конфигурации, шаблоны и инструкции для развёртывания рабочего окружения проекта **MiniMarket** на чистой виртуальной машине (**Ubuntu 26.04**, Proxmox).\
Хранится отдельно от репозитория с кодом приложения (`app-repo`), чтобы инфраструктуру можно было восстановить и поднять независимо от локального GitLab.

## Структура репозитория на данный момент

```text
infra-repo/
├── README.md            # Инструкция по развёртыванию окружения
└── docker-compose.yml   # Описание сервисов (на текущем шаге — только GitLab)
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

### 3. Установка и запуск Minikube и kubectl

Устанавливаем `kubectl` и `Minikube`, запускаем однонодовый кластер
на Kubernetes с CNI Flannel и проверяем готовность.

1. **Установка kubectl**

```bash
sudo snap install kubectl --classic
kubectl version --client
```

> Kubernetes поддерживает разницу в ±1 minor-версию между клиентом и сервером,
> поэтому несовпадение версий kubectl и ноды допустимо.

2. **Установка Minikube**

```bash
curl -LO https://github.com/kubernetes/minikube/releases/latest/download/minikube-linux-amd64
sudo install minikube-linux-amd64 /usr/local/bin/minikube
rm minikube-linux-amd64
minikube version   # ожидаем: v1.39.0 или новее
```

3. **Проверка доступа к реестрам образов**

```bash
curl -I --max-time 10 https://registry.k8s.io/v2/        # 401 — норма, реестр требует авторизацию
curl -I --max-time 10 https://registry-1.docker.io/v2/   # 401 — норма
```

> Если реестры не отвечают — проверить выход в интернет и DNS (`/etc/resolv.conf`):
> без них `minikube start` не сможет скачать системные образы.

4. **Запуск кластера**

```bash
minikube start \
  --driver=docker \
  --kubernetes-version=v1.35.0 \
  --cni=flannel
```

> Flannel выбран вместо дефолтного kindnet: в манифестах Minikube образ kindnetd
> ссылается на реестр `registry.k8s.io`, где нужного тега может не быть
> (образ публикуется в Docker Hub как `kindest/kindnetd`), что приводит
> к `ImagePullBackOff` и статусу узла `NotReady`.
>
> Если в сети требуется явный DNS для docker (в нашей сети — 192.168.100.11
> и 192.168.100.12), добавьте к команде:
> `--docker-opt="dns=192.168.100.11" --docker-opt="dns=192.168.100.12"`

5. **Проверка готовности (сначала подождать 1 минуту)**

```bash
minikube status
kubectl get nodes -o wide
kubectl get pods -A
```

**Критерий готовности:**
- `minikube status`: `host`, `kubelet`, `apiserver` — в состоянии `Running`;
- `kubectl get nodes -o wide`: узел `minikube` — `Ready`;
- `kubectl get pods -A`: все поды в статусе `Running`, в том числе
  `kube-flannel/kube-flannel-ds-*`, `coredns-*`, `etcd-*`,
  `kube-apiserver-*`, `kube-proxy-*`, `kube-scheduler-*`,
  `kube-controller-manager-*`, `storage-provisioner`.

Кластер считается не готовым, пока хотя бы один из этих подов не `Running`:
узел остаётся `NotReady`, а поды без тольераций висят в `Pending`.

### 4. Установка Harbor (локальный реестр образов)

Поднимаем приватный реестр Harbor на железном хосте на порту `8081` (HTTP,
без TLS) и настраиваем доверие Docker к нему. Harbor работает как набор
docker-контейнеров на хосте, отдельно от minikube.

> **Важно про порядок.** Сначала настраиваем доверие Docker (шаг 4.1),
> потом ставим Harbor (шаг 4.2–4.5). Рестарт docker-демона останавливает
> все контейнеры, включая minikube, — поэтому «опасный» рестарт делаем
> до установки, а после установки Docker не трогаем.

#### 4.1 Предварительные требования

```bash
docker --version
docker compose version   # нужно >= 2.23.1; если нет — sudo apt install docker-compose-plugin
```

> Рекомендуется 4 ГБ+ свободной RAM и 50 ГБ+ диска под данные реестра.

#### 4.2 Доверие Docker к реестру (если без TLS)

Так как реестр будет доступен по HTTP, Docker без настройки откажется
с ним работать (`http: server gave HTTP response to HTTPS client`).

Проверьте, существует ли `/etc/docker/daemon.json`. Если файл уже есть —
**добавьте** ключ `insecure-registries` в существующий конфиг, не затирая
остальные параметры. Если файла нет — создайте (подставьте реальный IP
хоста, без `http://`):

```bash
echo '{"insecure-registries":["192.168.91.202:8081"]}' | sudo tee /etc/docker/daemon.json
sudo systemctl restart docker
```

> Пишите IP явно, не через shell-переменную: если переменная объявлена
> в другой сессии, в файл запишется буквальная строка `"${VM_IP}:8081"`,
> и Docker упадёт при старте. Если это произошло:
> `sudo systemctl reset-failed docker.service` после исправления файла.

Проверяем, что демон поднялся и доверие активно:

```bash
systemctl is-active docker          # ожидаем: active
docker info | grep -A2 Insecure     # в списке должен быть 192.168.91.202:8081
```

Проверяем, что minikube пережил рестарт (контейнер поднимается сам
по restart policy `always`; если нет — просто `minikube start`, профиль цел):

```bash
minikube status
kubectl get pods -A
```

#### 4.3 Скачивание и распаковка Harbor

Актуальный релиз берём со страницы релизов `goharbor/harbor` на GitHub
(на момент написания — v2.16.0):

```bash
mkdir -p ~/opt ~/data/harbor
cd ~/opt
wget https://github.com/goharbor/harbor/releases/download/v2.15.5/harbor-offline-installer-v2.15.5.tgz
tar xzf harbor-offline-installer-v2.15.5.tgz
cd harbor
```

#### 4.4 Конфигурация harbor.yml

```bash
cp harbor.yml.tmpl harbor.yml
```

Откройте `harbor.yml` и обязательно поменяйте параметры:

- `hostname:` — реальный IP-адрес хоста (например, `192.168.91.202`),
  **без** `http://`, не `localhost` и не `127.0.0.1` — по этому адресу
  к реестру будут обращаться клиенты;
- `harbor_admin_password:` — собственный пароль вместо дефолтного
  `Harbor12345` (он общеизвестен);
- `data_volume:` — путь хранения данных, например `/home/builder/data/harbor`;
- блок `http:` — порт `8081`;
- блок `https:` — **закомментируйте целиком**, иначе `prepare` потребует
  сертификаты, которых нет.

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

#### 4.5 Установка

```bash
sudo ./install.sh
```

> Скрипт сам выполняет `prepare` и поднимает все контейнеры через
> docker compose. Отдельно `./prepare` перед установкой запускать не нужно —
> он используется при изменении конфигурации уже установленного Harbor.


#### 4.6 Проверка работоспособности

```bash
docker ps --filter "name=harbor"   # все контейнеры harbor-* в статусе Up
curl -I http://localhost:8081      # 200 или 302 — веб-интерфейс отвечает
```

Главная проверка — логин Docker в реестр (именно она показывает,
что доверие к insecure-реестру работает; без `http://`):

```bash
docker login 192.168.91.202:8081 -u admin   # пароль — из harbor_admin_password
```

Проверяем полный цикл push:

```bash
docker pull busybox:latest
docker tag busybox:latest 192.168.91.202:8081/library/busybox:test
docker push 192.168.91.202:8081/library/busybox:test
```

> Перед первым push создайте в веб-интерфейсе Harbor проект `library`
> (или разрешите публичные проекты в настройках).

**Критерий готовности:** все контейнеры `harbor-*` в статусе `Up`,
`docker login` проходит без ошибок TLS, тестовый образ успешно пушится
в реестр, minikube-кластер остаётся в `Running` / `Ready`.

#### 4.7 Известные проблемы

**1) `http: server gave HTTP response to HTTPS client` при push/login.**
Docker не добавлен в `insecure-registries` или рестарт демона не выполнен.
Проверьте `/etc/docker/daemon.json` (IP без `http://`, валидный JSON) и
перезапустите Docker.

**2) Docker не стартует после правки `daemon.json`
(`Start request repeated too quickly`).**
Скорее всего, в файл попала буквальная переменная (`"${VM_IP}:8081"`)
или сломан JSON. Исправьте файл, затем:

```bash
sudo systemctl reset-failed docker.service
sudo systemctl restart docker
```

**3) После перезапуска Docker часть контейнеров Harbor не поднимается.**
Известная особенность Harbor: рестарт демона останавливает контейнеры,
и не все корректно стартуют обратно. Лечение — перезапустить стек целиком:

```bash
cd ~/opt/harbor/harbor
docker compose down
docker compose up -d
```

**4) Minikube в статусе `Stopped` после рестарта Docker.**
Нормальное поведение: контейнер получает SIGKILL, состояние сохранено.
Лечение: `minikube start` — кластер восстановится из профиля.

**5) `prepare` падает на отсутствии сертификатов.**
Не закомментирован блок `https:` в `harbor.yml` — закомментируйте его целиком.


### 5. Клонирование репозитория

Стягиваем инфраструктурный репозиторий в рабочую папку пользователя `builder`.

1. **Замените `<URL_INFRA_REPO>`** на реальную ссылку вашего репозитория на GitHub (например, `https://github.com/ShemetovDanila/DevOpsPro_admin.git`).
2. Выполните команды:

   ```bash
   mkdir -p ~/work
   cd ~/work
   git clone <URL_INFRA_REPO> infra-repo
   cd infra-repo
   ```

### 6. Запуск Docker Compose

Поднимаем окружения.

```bash
cd ~/work/infra-repo
docker compose up -d
```

Проверка:

```bash
docker compose ps
docker compose logs --tail=30 gitlab
curl -I http://localhost:8080
```