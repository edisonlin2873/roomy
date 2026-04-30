import json
import os
from pathlib import Path
from typing import Any, Dict, Optional

import google.generativeai as genai
import requests
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field


load_dotenv()

GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "")
SERPAPI_KEY = os.getenv("SERP_API_KEY", "")
FAL_KEY = os.getenv("FALAI_API_KEY", "")

if GEMINI_API_KEY:
    genai.configure(api_key=GEMINI_API_KEY)


app = FastAPI(title="Roomwalker API", version="1.0.0")
BASE_DIR = Path(__file__).resolve().parent

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:8080",
        "http://127.0.0.1:8080",
        "http://localhost:5500",
        "http://127.0.0.1:5500",
    ],
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class GenerateRoomRequest(BaseModel):
    prompt: str = Field(..., min_length=1)


class FurniturePlacementRequest(BaseModel):
    furniture_id: str = Field(..., min_length=1)
    x: float
    y: float
    room_width: float
    room_depth: float


class ProductRequest(BaseModel):
    furniture_id: str = Field(..., min_length=1)
    product_query: str = Field(..., min_length=1)


class GenerateModelRequest(BaseModel):
    image_url: str = Field(..., min_length=1)


def _safe_float(value: Any) -> Optional[float]:
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    s = str(value).replace("$", "").replace(",", "").strip()
    try:
        return float(s)
    except ValueError:
        return None


def _parse_model_json(text: str) -> Dict[str, Any]:
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = cleaned.strip("`")
        cleaned = cleaned.replace("json\n", "", 1).strip()
    try:
        data = json.loads(cleaned)
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=500, detail=f"Gemini returned non-JSON output: {exc}") from exc
    if not isinstance(data, dict):
        raise HTTPException(status_code=500, detail="Gemini returned JSON but not an object.")
    return data


def _search_products(query: str) -> Dict[str, Any]:
    if not SERPAPI_KEY:
        raise HTTPException(status_code=500, detail="Missing SERP_API_KEY in environment.")

    params = {
        "engine": "google_shopping",
        "q": query,
        "api_key": SERPAPI_KEY,
        "num": 10,
        "gl": "us",
        "hl": "en",
    }

    try:
        resp = requests.get("https://serpapi.com/search.json", params=params, timeout=20)
        resp.raise_for_status()
    except requests.RequestException as exc:
        raise HTTPException(status_code=502, detail=f"SerpAPI request failed: {exc}") from exc

    payload = resp.json()
    results = payload.get("shopping_results", []) or []
    if not results:
        raise HTTPException(status_code=404, detail="No product results found.")

    def normalize(item: Dict[str, Any]) -> Dict[str, Any]:
        return {
            "name": item.get("title", ""),
            "price": item.get("price", ""),
            "url": item.get("link", ""),
            "image": item.get("thumbnail", ""),
        }

    top = normalize(results[0])
    alternatives = [normalize(item) for item in results[1:4]]
    return {"top_result": top, "alternatives": alternatives}


def _generate_glb_with_fal(image_url: str) -> str:
    if not FAL_KEY:
        raise HTTPException(status_code=500, detail="Missing FALAI_API_KEY in environment.")

    model_path = os.getenv("FAL_TRELLIS_MODEL", "fal-ai/trellis")
    submit_url = f"https://queue.fal.run/{model_path}"
    headers = {"Authorization": f"Key {FAL_KEY}", "Content-Type": "application/json"}
    body = {"image_url": image_url}

    try:
        submit_resp = requests.post(submit_url, headers=headers, json=body, timeout=30)
        submit_resp.raise_for_status()
    except requests.RequestException as exc:
        raise HTTPException(status_code=502, detail=f"fal.ai submit failed: {exc}") from exc

    submit_data = submit_resp.json()
    status_url = submit_data.get("status_url")
    response_url = submit_data.get("response_url")

    if not status_url and not response_url:
        direct = submit_data.get("output") or {}
        glb_url = direct.get("glb_url") or direct.get("url")
        if glb_url:
            return glb_url
        raise HTTPException(status_code=500, detail="fal.ai did not return polling or output URLs.")

    final_data: Dict[str, Any] = {}
    if response_url:
        try:
            response_resp = requests.get(response_url, headers=headers, timeout=60)
            response_resp.raise_for_status()
            final_data = response_resp.json()
        except requests.RequestException:
            final_data = {}

    if not final_data and status_url:
        for _ in range(15):
            try:
                status_resp = requests.get(status_url, headers=headers, timeout=20)
                status_resp.raise_for_status()
            except requests.RequestException as exc:
                raise HTTPException(status_code=502, detail=f"fal.ai status polling failed: {exc}") from exc
            status_payload = status_resp.json()
            state = str(status_payload.get("status", "")).lower()
            if state in {"completed", "succeeded", "success"}:
                final_data = status_payload
                break
            if state in {"failed", "error"}:
                raise HTTPException(status_code=500, detail=f"fal.ai generation failed: {status_payload}")

    output = final_data.get("output") or final_data.get("data") or final_data
    if isinstance(output, dict):
        glb_url = output.get("glb_url") or output.get("url") or (output.get("model") or {}).get("url")
        if glb_url:
            return glb_url

    if isinstance(output, list):
        for item in output:
            if isinstance(item, dict):
                glb_url = item.get("glb_url") or item.get("url")
                if glb_url:
                    return glb_url

    raise HTTPException(status_code=500, detail="Could not find .glb URL in fal.ai response.")


@app.get("/health")
def health() -> Dict[str, str]:
    return {"status": "ok"}


@app.get("/")
def root() -> FileResponse:
    return FileResponse(BASE_DIR / "index.html")


@app.get("/index.html")
def index_page() -> FileResponse:
    return FileResponse(BASE_DIR / "index.html")


@app.get("/app.html")
def app_page() -> FileResponse:
    return FileResponse(BASE_DIR / "app.html")


@app.get("/app.js")
def app_script() -> FileResponse:
    return FileResponse(BASE_DIR / "app.js", media_type="application/javascript")


@app.post("/generate-room")
def generate_room(req: GenerateRoomRequest) -> Dict[str, Any]:
    if not GEMINI_API_KEY:
        raise HTTPException(status_code=500, detail="Missing GEMINI_API_KEY in environment.")

    system_prompt = (
        "You are a room designer AI. Given a room description, return ONLY "
        "valid JSON with no markdown, no backticks, no explanation."
    )
    user_prompt = (
        f"Generate a furnished room layout for: {req.prompt}\n\n"
        "Return JSON in exactly this shape:\n"
        "{\n"
        "  room: { width: number, depth: number, style_prompt: string },\n"
        "  furniture: [\n"
        "    {\n"
        "      id: string,\n"
        "      name: string,\n"
        "      product_query: string (specific search query for this item e.g. 'japandi oak platform bed'),\n"
        "      x: number,\n"
        "      y: number,\n"
        "      rotation: number,\n"
        "      width: number,\n"
        "      depth: number,\n"
        "      glb_url: null\n"
        "    }\n"
        "  ],\n"
        "  lights: [\n"
        "    { id: string, type: 'ambient'|'key'|'accent', intensity: number, color_temp: number }\n"
        "  ]\n"
        "}\n"
        "Include 5-8 furniture items. Room width and depth in meters (3-6m each).\n"
        "Furniture x/y positions must fit within the room boundaries."
    )

    try:
        model = genai.GenerativeModel(model_name="gemini-2.5-flash", system_instruction=system_prompt)
        response = model.generate_content(user_prompt)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Gemini request failed: {exc}") from exc

    text = getattr(response, "text", "") or ""
    if not text:
        raise HTTPException(status_code=500, detail="Gemini returned an empty response.")

    payload = _parse_model_json(text)
    return {
        "room": payload.get("room", {}),
        "furniture": payload.get("furniture", []),
        "lights": payload.get("lights", []),
    }


@app.post("/validate-placement")
def validate_placement(req: FurniturePlacementRequest) -> Dict[str, Any]:
    in_bounds = (0 <= req.x <= req.room_width) and (0 <= req.y <= req.room_depth)
    clamped_x = min(max(req.x, 0.0), req.room_width)
    clamped_y = min(max(req.y, 0.0), req.room_depth)

    return {
        "valid": in_bounds,
        "suggested_x": req.x if in_bounds else clamped_x,
        "suggested_y": req.y if in_bounds else clamped_y,
    }


@app.post("/get-product")
def get_product(req: ProductRequest) -> Dict[str, Any]:
    product_result = _search_products(req.product_query)
    top_result = product_result["top_result"]
    alternatives = product_result["alternatives"]

    return {
        "furniture_id": req.furniture_id,
        "name": top_result.get("name", ""),
        "price": top_result.get("price", ""),
        "url": top_result.get("url", ""),
        "image": top_result.get("image", ""),
        "alternatives": alternatives,
    }


@app.post("/generate-model")
def generate_model(req: GenerateModelRequest) -> Dict[str, Any]:
    glb_url = _generate_glb_with_fal(req.image_url)
    return {"glb_url": glb_url}


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("server:app", host="0.0.0.0", port=8000, reload=True)
