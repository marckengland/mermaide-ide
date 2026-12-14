plugins {
    kotlin("jvm")
    id("io.gitlab.arturbosch.detekt") version "1.23.6"
}

dependencies {
    testImplementation("net.jqwik:jqwik:1.9.0")
}
