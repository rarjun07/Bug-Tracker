from functools import lru_cache
from ipaddress import ip_network

from pydantic import Field, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    app_name: str = "Bug Tracker API"
    app_env: str = "development"
    database_url: str = "postgresql+psycopg://bugtracker:bugtracker@localhost:5432/bugtracker"
    jwt_secret_key: SecretStr = SecretStr("")
    jwt_access_token_expire_minutes: int = Field(default=30, gt=0, le=1440)
    frontend_origin: str = "http://localhost:5173"
    auth_login_rate_limit: int = Field(default=10, ge=1, le=1000)
    auth_login_rate_window_seconds: int = Field(default=900, ge=1, le=86400)
    auth_registration_rate_limit: int = Field(default=10, ge=1, le=100)
    auth_registration_rate_window_seconds: int = Field(default=3600, ge=1, le=604800)
    rate_limit_hmac_key: SecretStr = SecretStr("")
    trusted_proxy_cidrs: str = ""
    registration_enabled: bool = True
    enable_hsts: bool = False

    @model_validator(mode="after")
    def validate_rate_limit_hmac_key(self) -> "Settings":
        key = self.effective_rate_limit_hmac_key
        if len(key) < 32:
            raise ValueError(
                "RATE_LIMIT_HMAC_KEY or JWT_SECRET_KEY must contain at least 32 characters"
            )
        return self

    @property
    def effective_rate_limit_hmac_key(self) -> str:
        return self.rate_limit_hmac_key.get_secret_value() or self.jwt_secret_key.get_secret_value()

    @field_validator("trusted_proxy_cidrs")
    @classmethod
    def validate_trusted_proxy_cidrs(cls, value: str) -> str:
        for cidr in filter(None, (item.strip() for item in value.split(","))):
            try:
                ip_network(cidr, strict=False)
            except ValueError as exc:
                raise ValueError("TRUSTED_PROXY_CIDRS must contain valid IP addresses or CIDRs") from exc
        return value

    @field_validator("database_url", mode="before")
    @classmethod
    def use_psycopg_driver(cls, value: str) -> str:
        """Railway's standard PostgreSQL URL needs an explicit installed driver."""
        if value.startswith("postgres://"):
            return "postgresql+psycopg://" + value.removeprefix("postgres://")
        if value.startswith("postgresql://"):
            return "postgresql+psycopg://" + value.removeprefix("postgresql://")
        return value

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")


@lru_cache
def get_settings() -> Settings:
    return Settings()
