"""RFB（RFC 6143）协议引擎：传输、握手、认证、解码。

模块划分：
  const        协议常量
  errors       异常类型
  des          VNC 口令认证使用的 DES
  pixelformat  像素格式与 RGBA 转换
  transport    TCP / SSH 通道 / TLS 三种字节流
  auth         None / VNC / Tight / VeNCrypt / ARD(DH) 认证
  decoders     Raw、CopyRect、RRE、CoRRE、Hextile、Zlib、Tight、ZRLE
  client       RfbClient：一次远程桌面连接
"""
