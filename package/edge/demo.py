"""生成可重复检查的合成工位画面。"""
from struct import pack
from uuid import uuid4
from zlib import compress,crc32

from .types import Box,Frame,now_iso


def preview(index: int, part: Box | None = None, defect: Box | None = None) -> Frame:
    width,height=480,270
    belt = bytes((54+index%7,63+index%5,70))
    stripe = bytes((63+index%7,71+index%5,77))
    rows = [bytearray((stripe if y%18==0 else belt)*width) for y in range(height)]
    if part:
        x0,y0,x1,y1 = map(int,part.pixels(width,height))
        for y in range(y0,y1):
            tone=bytes((177+y%8,190+y%7,199))
            rows[y][x0*3:x1*3]=tone*(x1-x0)
    if defect:
        x0,y0,x1,y1=map(int,defect.pixels(width,height))
        for x in range(x0,x1):
            y=int(y1-(y1-y0)*(x-x0)/max(1,x1-x0))
            for dy in (0,1):
                if y+dy<height:
                    rows[y+dy][x*3:x*3+3]=b"5@H"
    def chunk(kind: bytes,data: bytes) -> bytes:
        return pack("!I",len(data))+kind+data+pack("!I",crc32(kind+data))
    pixels=b"".join(b"\0"+row for row in rows)
    blob=(b"\x89PNG\r\n\x1a\n"+chunk(b"IHDR",pack("!IIBBBBB",width,height,8,2,0,0,0))
          +chunk(b"IDAT",compress(pixels,1))+chunk(b"IEND",b""))
    return Frame(uuid4().hex,now_iso(),width,height,blob)
