from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
import sqlite3

app = FastAPI(title="Nroz FastAPI Starter", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


class ItemIn(BaseModel):
    name: str
    price: float = 0.0


@app.get("/health")
def health():
    return {"status": "ok", "sqlite": sqlite3.sqlite_version}


@app.post("/items")
def create_item(item: ItemIn):
    return {"ok": True, "item": item.model_dump()}
