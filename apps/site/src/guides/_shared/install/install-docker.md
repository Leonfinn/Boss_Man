First check whether Docker is already installed:

```sh Run on the machine
docker compose version
```

If it prints `Docker Compose version` and a number, go to the next step. If it says `command not found`, install Docker with Docker's own install script. These lines are for Ubuntu and Debian:

```sh Run on the machine
sudo apt-get update && sudo apt-get install -y curl
curl -fsSL https://get.docker.com -o get-docker.sh
sudo sh get-docker.sh
sudo usermod -aG docker $USER
```

The last line lets you run Docker without `sudo`. It takes effect when you next log in, so type `exit`, then open the terminal again. Docker describes the same steps on its [Ubuntu](https://docs.docker.com/engine/install/ubuntu/) and [Debian](https://docs.docker.com/engine/install/debian/) pages.

:::worked
`docker compose version` prints `Docker Compose version` and a number.
:::
