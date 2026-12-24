FROM emscripten/emsdk:6.0.13@sha256:fb7864e398acfda863dfcea78b8bc8adad359fa60c6a0bbeb845931de64aa68a
RUN apt-get update && apt-get install -y --no-install-recommends ninja-build rsync
WORKDIR /wasm
COPY z.tar.gz p.tar.gz ./
RUN mkdir zlib pcre2 && tar xzf z.tar.gz -C zlib --strip-components=1 && tar xzf p.tar.gz -C pcre2 --strip-components=1
WORKDIR /wasm/zlib
RUN emconfigure ./configure --static --prefix=/wasm && EMCC_CFLAGS=-Wno-deprecated-non-prototype emmake make -j4 && emmake make install
WORKDIR /wasm/pcre2/build
RUN emcmake cmake -DCMAKE_INSTALL_PREFIX=/wasm -DPCRE2GREP_SUPPORT_JIT=OFF -G Ninja .. && ninja -j4 && ninja install
WORKDIR /swipl-devel
COPY source.tar.gz .
RUN tar xzf source.tar.gz --strip-components=1
RUN apt-get install -y --no-install-recommends pkg-config
WORKDIR /swipl-devel/build.wasm
ENV LDFLAGS="-s STACK_SIZE=1048576"
RUN emcmake cmake -DCMAKE_BUILD_TYPE=Release -DCMAKE_FIND_ROOT_PATH=/wasm -DUSE_GMP=OFF -DINSTALL_DOCUMENTATION=OFF -DINSTALL_QLF=ON -DINSTALL_PROLOG_SRC=OFF -G Ninja ..
RUN ninja -j4
