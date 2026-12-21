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

Устанавливаем `kubectl` и `Minikube`, заранее настраиваем сеть/DNS (чтобы избежать ошибок скачивания образов по IPv6 и сбоев внутреннего DNS `192.168.49.1:53`) и запускаем однонодовый кластер.

1. **Установить `kubectl` (если ещё не установлен):**

   ```bash
   sudo snap install kubectl --classic
   kubectl version --client
   ```

2. **Проверить доступность реестра образов с ВМ:**

   ```bash
   curl -4 -I --max-time 10 https://registry.k8s.io/v2/
   ```

   *(Если команда не отвечает, проверьте выход в интернет и DNS в `/etc/resolv.conf` — без доступа к реестру `minikube start` не сможет скачать системные образы.)*

3. **Установить `Minikube`:**

   ```bash
   curl -LO https://github.com/kubernetes/minikube/releases/latest/download/minikube-linux-amd64
   sudo install minikube-linux-amd64 /usr/local/bin/minikube
   rm minikube-linux-amd64
   ```

4. **Очистить предыдущие неудачные попытки (если были):**

   ```bash
   minikube delete --purge
   ```

5. **Запустить Minikube с явным DNS, стабильной версией Kubernetes и без проблемного swap-предупреждения:**

   ```bash
   minikube start \
     --driver=docker \
     --kubernetes-version=v1.35.0 \
     --image-repository=registry.k8s.io \
     --extra-config=kubelet.fail-swap-on=false \
     --docker-opt="dns=8.8.8.8" \
     --docker-opt="dns=1.1.1.1"
   ```

   *(Если в вашей сети `8.8.8.8` / `1.1.1.1` недоступны, замените их на рабочий DNS вашей инфраструктуры.)*

6. **Обновить контекст `kubectl` и проверить кластер:**

   ```bash
   minikube update-context
   minikube status
   kubectl get nodes -o wide
   kubectl get pods -A
   ```

**Критерий готовности:** В `minikube status` строки `host`, `kubelet`, `apiserver` в состоянии `Running`, а `kubectl get nodes -o wide` показывает узел `minikube` со статусом `Ready`.

### 4. Установка Harbor

Поднимаем локальный реестр образов `Harbor` на порту `8081` и настраиваем доверие Docker к нему.

1. Скачайте актуальный релиз `harbor-offline-installer` со страницы релизов `goharbor/harbor` на GitHub и распакуйте его в `~/opt/harbor` (чтобы внутри лежал `harbor.yml.tmpl` и `install.sh`).
2. Скопируйте шаблон конфига:

   ```bash
   mkdir -p ~/opt/harbor ~/data/harbor
   cd ~/opt/harbor
   cp harbor.yml.tmpl harbor.yml
   ```
3. Откройте `harbor.yml` и **обязательно поменяйте три параметра**:
   * `hostname`: замените на реальный IP-адрес вашей ВМ (например, `192.168.1.50`), без `http://`.
   * `data_volume`: замените на `/home/builder/data/harbor`.
   * `http.port`: задайте `8081` (в блоке `http:`). Если HTTPS не используете, закомментируйте блок `https:` целиком.
4. Запустите подготовку и установку:

   ```bash
   ./prepare
   ./install.sh
   ```
5. Доверие Docker к локальному реестру (если без TLS). **Замените `<VM_IP>` на реальный IP ВМ**:

   ```bash
   echo '{"insecure-registries":["<VM_IP>:8081"]}' | sudo tee /etc/docker/daemon.json
   sudo systemctl restart docker
   ```

Проверка:

```bash
docker ps --filter "name=harbor"
curl -I http://localhost:8081
```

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