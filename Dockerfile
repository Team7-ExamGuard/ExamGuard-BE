# syntax=docker/dockerfile:1

# ---------- 1단계: 빌드 ----------
FROM eclipse-temurin:21-jdk AS build
WORKDIR /workspace

COPY gradlew settings.gradle build.gradle ./
COPY gradle gradle
COPY src src

# Gradle 캐시를 BuildKit 캐시로 재사용 → 의존성을 매번 다시 받지 않음
# bootJar만 실행하므로 build/libs에는 실행 가능한 jar 하나만 생성됨
RUN --mount=type=cache,target=/root/.gradle \
    ./gradlew bootJar --no-daemon \
 && cp build/libs/*.jar application.jar \
 && java -Djarmode=tools -jar application.jar extract --layers --destination extracted

# ---------- 2단계: 실행 ----------
FROM eclipse-temurin:21-jre
WORKDIR /app

RUN groupadd --system spring && useradd --system --gid spring --no-create-home spring

# OpenTelemetry Java agent (트레이스 수집, v2.34.0)
# 이미지에는 파일만 넣고, 켜는 건 쿠버네티스 환경 변수 JAVA_TOOL_OPTIONS로 한다 (로컬 docker compose에는 영향 없음)
# --checksum: 받은 파일이 GitHub 릴리스 원본과 같은지 검증
# --chmod: URL로 받은 파일은 기본 권한이 600(root만 읽기)이라 spring 사용자가 읽을 수 있게 644로
ADD --checksum=sha256:da44154cea128257779c8a782b9651fd7c0c6aa177cd3810f9a867ac8509555d --chmod=644 \
    https://github.com/open-telemetry/opentelemetry-java-instrumentation/releases/download/v2.34.0/opentelemetry-javaagent.jar \
    /app/opentelemetry-javaagent.jar

# 자주 안 바뀌는 레이어부터 복사 → 코드만 바뀌면 마지막 레이어만 새로 받음
COPY --from=build /workspace/extracted/dependencies/ ./
COPY --from=build /workspace/extracted/spring-boot-loader/ ./
COPY --from=build /workspace/extracted/snapshot-dependencies/ ./
COPY --from=build /workspace/extracted/application/ ./

USER spring
EXPOSE 8080

ENTRYPOINT ["java", "-XX:MaxRAMPercentage=75.0", "-jar", "application.jar"]
